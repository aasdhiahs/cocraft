FROM node:22-alpine
WORKDIR /app
COPY shared ./shared
COPY server ./server
ENV PORT=8799
EXPOSE 8799
USER node
WORKDIR /app/server
CMD ["node", "index.cjs"]
