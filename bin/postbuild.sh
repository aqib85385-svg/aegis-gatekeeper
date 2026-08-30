#!/bin/bash

set -e

rm -rf .amplify-hosting

mkdir -p .amplify-hosting/compute/default

# Remove development-only packages to keep the compute bundle small
npm prune --omit=dev

# Copy the production application
cp server.js .amplify-hosting/compute/default/
cp -r api .amplify-hosting/compute/default/api
cp -r scripts .amplify-hosting/compute/default/scripts
cp -r dist .amplify-hosting/compute/default/dist
cp -r node_modules .amplify-hosting/compute/default/node_modules

# Copy package metadata
cp package.json .amplify-hosting/compute/default/
cp package-lock.json .amplify-hosting/compute/default/
