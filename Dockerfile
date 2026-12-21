# Container for a hosted copy (Fly.io and the like). Not needed on your own computer: `node server.js` does that.
FROM node:22-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 MOTO_AREAS=/data/areas
WORKDIR /app
COPY server.js build.js index.html ./
COPY data/home.bin ./data/
EXPOSE 8080
# /data is the persistent disk for areas built on demand. It mounts owned by root, so hand its folder to the
# unprivileged "node" user first, then run the server as that user.
CMD ["sh", "-c", "mkdir -p /data/areas && chown node:node /data/areas && exec setpriv --reuid=node --regid=node --init-groups node server.js"]
