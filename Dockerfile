# Container for a hosted copy (Fly.io and the like). Not needed on your own computer: `node server.js` does that.
FROM node:22-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY server.js index.html ./
COPY data/graph.json data/pois.json data/dem.bin ./data/
USER node
EXPOSE 8080
CMD ["node", "server.js"]
