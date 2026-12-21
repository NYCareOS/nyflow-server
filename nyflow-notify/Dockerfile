FROM node:22-alpine AS build
WORKDIR /srv
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json .
COPY src src
COPY test test
RUN npm run build && npm prune --omit=dev --no-audit --no-fund
FROM node:22-alpine
WORKDIR /srv
COPY --from=build /srv/node_modules node_modules
COPY --from=build /srv/dist/src dist/src
COPY --chown=node:node package.json .
COPY --chown=node:node public public
USER node
CMD ["npm","start"]
