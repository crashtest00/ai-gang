# Node 22.18 or later: the registry loads each module's TypeScript definition
# file with require(), which strips its types with no flag from 22.18 (Agent
# Discovery REQ-03; Agent Definitions REQ-05).
FROM node:22.23-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --only=production

COPY . .

CMD ["node", "src/index.js"]
