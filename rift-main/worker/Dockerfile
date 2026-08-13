FROM node:22-alpine

WORKDIR /app

# Install OpenSSL (required by Prisma on Alpine)
RUN apk add --no-cache openssl

# Copy root prisma schema first (needed for generate)
COPY prisma/schema.prisma ./prisma/schema.prisma

# Copy worker package files and install
COPY worker/package*.json ./worker/
WORKDIR /app/worker
RUN npm install

# Generate Prisma client from root schema
RUN npx prisma generate --schema=../prisma/schema.prisma

# Copy worker source
COPY worker/ .

# Build TypeScript
RUN npx tsc

# Remove dev dependencies for smaller image
RUN npm prune --production

# Start
CMD ["node", "dist/index.js"]
