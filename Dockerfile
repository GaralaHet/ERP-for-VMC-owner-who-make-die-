# Molding factory app - Docker image
FROM node:20-alpine

WORKDIR /app

# Install dependencies first (better build caching)
COPY package.json package-lock.json* ./
RUN npm install --production --no-audit --no-fund

# Copy the rest of the app code
COPY db.js server.js ./
COPY public ./public

EXPOSE 3000

CMD ["node", "server.js"]
