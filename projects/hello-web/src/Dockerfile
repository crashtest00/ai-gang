FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
# The Beta port contract: every project's app listens on 8080 inside its
# container, the port the Beta VM's deploy scripts route to.
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
