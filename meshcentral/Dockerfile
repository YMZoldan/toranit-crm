FROM node:20-bookworm-slim
WORKDIR /opt/mc
RUN npm install meshcentral --omit=dev && mkdir -p meshcentral-data meshcentral-files meshcentral-backups meshcentral-web/public
COPY config.json /config/config.json
EXPOSE 4430
CMD ["sh", "-c", "cp /config/config.json /opt/mc/meshcentral-data/config.json && exec node node_modules/meshcentral"]
