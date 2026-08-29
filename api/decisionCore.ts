```ts
import { formatError, type FormattedError } from './errorHelper.js';
import {
  buildPromptParts,
  type TelemetryData,
  type GeminiPart
} from './promptBuilder.js';
import { logger } from './logger.js';
import {
  BedrockRuntimeClient,
  ConverseCommand
} from '@aws-sdk/client-bedrock-runtime';

const CACHE_TTL_MS = 5 * 60 * 1000;

export interface DecisionResponse {
  status: 'ALLOW' | 'REVIEW' | 'DENY';
  action: string;
  explanation: string;
  translation: string;
}

interface CacheEntry {
  response: DecisionResponse;
  timestamp: number;
}

const requestCache = new Map<string, CacheEntry>();

export interface DecisionRequestBody {
  image?: string;
  text?: string;
  telemetry?: TelemetryData;
}

export interface ProcessDecisionResult {
  status: number;
  data: DecisionResponse | FormattedError;
}

function hashString(str: string | undefined): string {
  if (!str) return 'empty';

  let hash = 0;

  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }

  return hash.toString(16);
}

function getCacheKey(
  image: string | undefined,
  text: string | undefined,
  telemetry: TelemetryData | undefined
): string {
  const imageHash = hashString(image);
  const textHash = hashString(text);

  return `${textHash}:${imageHash}:${telemetry?.queueMinutes ?? 0}:${telemetry?.timeToKickoff ?? 0}`;
}

function getCachedResponse(
  image: string | undefined,
  text: string | undefined,
  telemetry: TelemetryData | undefined
): DecisionResponse | null {
  const key = getCacheKey(image, text, telemetry);
  const now = Date.now();

  const entry = requestCache.get(key);

  if (!entry) {
    return null;
  }

  if (now - entry.timestamp < CACHE_TTL_MS) {
    logger.info('cache_hit', key);
    return entry.response;
  }

  logger.info('cache_expired', key);
  requestCache.delete(key);

  return null;
}

function setCachedResponse(
  image: string | undefined,
  text: string | undefined,
  telemetry: TelemetryData | undefined,
  response: DecisionResponse
): void {
  const key = getCacheKey(image, text, telemetry);

  if (requestCache.size >= 500) {
    const firstKey = requestCache.keys().next().value;

    if (firstKey) {
      requestCache.delete(firstKey);
    }
  }

  requestCache.set(key, {
    response,
    timestamp: Date.now()
  });

  logger.info('cache_set', key);
}

if (typeof setInterval !== 'undefined') {
  const interval = setInterval(() => {
    const now = Date.now();

    for (const [key, entry] of requestCache.entries()) {
      if (now - entry.timestamp >= CACHE_TTL_MS) {
        requestCache.delete(key);
      }
    }
  }, 60000);

  if (interval && typeof interval.unref === 'function') {
    interval.unref();
  }
}

type ValidationResult =
  | {
      success: true;
      region: string;
      modelId: string;
    }
  | {
      success: false;
      error: ProcessDecisionResult;
    };

function validateRequest(
  image: string | undefined,
  platformName: string
): ValidationResult {
  if (
    image &&
    (
      typeof image !== 'string' ||
      image.trim() === '' ||
      !/^[A-Za-z0-9+/=]+$/.test(image.replace(/\s/g, ''))
    )
  ) {
    logger.error('invalid_image_format');

    return {
      success: false,
      error: {
        status: 400,
        data: formatError(
          'Invalid image format: Must be a valid Base64 payload.'
        )
      }
    };
  }

  const region = process.env.AWS_REGION;
  const modelId = process.env.BEDROCK_MODEL_ID;

  logger.info('bedrock_config_status', {
    region: region || 'missing',
    modelId: modelId || 'missing'
  });

  if (!region || !modelId) {
    logger.error('missing_bedrock_config');

    return {
      success: false,
      error: {
        status: 500,
        data: formatError(
          `Amazon Bedrock is not configured on ${platformName}.`,
          'AWS_REGION or BEDROCK_MODEL_ID is undefined or empty.'
        )
      }
    };
  }

  return {
    success: true,
    region,
    modelId
  };
}

interface BedrockTextContent {
  text: string;
}

interface BedrockImageContent {
  image: {
    format: 'jpeg' | 'png' | 'webp';
    source: {
      bytes: Uint8Array;
    };
  };
}

type BedrockContent =
  | BedrockTextContent
  | BedrockImageContent;

function convertPartsToBedrockContent(
  parts: GeminiPart[]
): BedrockContent[] {
  const content: BedrockContent[] = [];

  for (const part of parts) {
    if ('text' in part && typeof part.text === 'string') {
      content.push({
        text: part.text
      });

      continue;
    }

    if ('inlineData' in part && part.inlineData?.data) {
      const mimeType = part.inlineData.mimeType;

      let format: 'jpeg' | 'png' | 'webp' = 'jpeg';

      if (mimeType === 'image/png') {
        format = 'png';
      } else if (mimeType === 'image/webp') {
        format = 'webp';
      }

      const binaryString = atob(part.inlineData.data);
      const bytes = new Uint8Array(binaryString.length);

      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }

      content.push({
        image: {
          format,
          source: {
            bytes
          }
        }
      });
    }
  }

  return content;
}

async function fetchDecisionFromBedrock(
  parts: GeminiPart[],
  region: string,
  modelId: string,
  signal: AbortSignal
): Promise<DecisionResponse> {
  const client = new BedrockRuntimeClient({
    region
  });

  const content = convertPartsToBedrockContent(parts);

  const command = new ConverseCommand({
    modelId,
    messages: [
      {
        role: 'user',
        content
      }
    ],
    inferenceConfig: {
      maxTokens: 512,
      temperature: 0.2
    }
  });

  const responsePromise = client.send(command);

  const response = await Promise.race([
    responsePromise,
    new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(new Error('Bedrock request timed out'));
        return;
      }

      signal.addEventListener(
        'abort',
        () => reject(new Error('Bedrock request timed out')),
        { once: true }
      );
    })
  ]);

  const modelText = response.output?.message?.content
    ?.find((item) => 'text' in item && typeof item.text === 'string');

  if (!modelText || !('text' in modelText)) {
    throw new Error('Empty response from Amazon Bedrock');
  }

  const rawText = modelText.text.trim();

  logger.info(
    'bedrock_response_received',
    rawText.substring(0, 100) + '...'
  );

  let decisionData: DecisionResponse;

  try {
    decisionData = JSON.parse(rawText) as DecisionResponse;
  } catch (error) {
    logger.error(
      'bedrock_json_parse_error',
      error instanceof Error ? error.message : String(error)
    );

    throw new Error('Amazon Bedrock returned invalid JSON');
  }

  if (
    !decisionData ||
    !['ALLOW', 'REVIEW', 'DENY'].includes(decisionData.status) ||
    typeof decisionData.action !== 'string' ||
    typeof decisionData.explanation !== 'string' ||
    typeof decisionData.translation !== 'string'
  ) {
    throw new Error('Amazon Bedrock returned an invalid decision structure');
  }

  return decisionData;
}

export async function processDecision(
  body: DecisionRequestBody | undefined,
  platformName: string
): Promise<ProcessDecisionResult> {
  const { image, text, telemetry } = body || {};

  // 1. Cache lookup
  const cachedResponse = getCachedResponse(
    image,
    text,
    telemetry
  );

  if (cachedResponse) {
    return {
      status: 200,
      data: cachedResponse
    };
  }

  // 2. Input validation and Bedrock configuration
  const validation = validateRequest(
    image,
    platformName
  );

  if (!validation.success) {
    return validation.error;
  }

  // 3. Timeout controller
  const controller = new AbortController();

  const timeoutId = setTimeout(() => {
    controller.abort();
  }, 10000);

  try {
    // 4. Build existing Aegis prompt
    const parts = buildPromptParts(
      text,
      telemetry,
      image
    );

    logger.info(
      'fetching_bedrock_model',
      validation.modelId
    );

    // 5. Send request to Amazon Bedrock
    const decisionData = await fetchDecisionFromBedrock(
      parts,
      validation.region,
      validation.modelId,
      controller.signal
    );

    clearTimeout(timeoutId);

    // 6. Cache successful decision
    setCachedResponse(
      image,
      text,
      telemetry,
      decisionData
    );

    // 7. Return decision
    logger.info(
      'decision_parsed',
      {
        status: decisionData.status
      }
    );

    return {
      status: 200,
      data: decisionData
    };
  } catch (error) {
    clearTimeout(timeoutId);

    const errorMessage =
      error instanceof Error
        ? error.message
        : String(error);

    const errorStack =
      error instanceof Error
        ? error.stack
        : '';

    logger.error(
      'exception_caught',
      errorMessage,
      errorStack
    );

    return {
      status: 500,
      data: formatError(
        'Failed to process decision request: ' +
          errorMessage,
        errorMessage,
        errorStack
      )
    };
  }
}
```
