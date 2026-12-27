FROM node:24-alpine AS build

WORKDIR /app

COPY package.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

RUN npm install

COPY backend/ ./backend/
COPY frontend/ ./frontend/

RUN npm run build -w frontend
RUN npm run build -w backend

# ---

FROM node:24-alpine AS runtime

RUN apk add --no-cache su-exec

WORKDIR /app

COPY package.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

RUN npm install --omit=dev -w backend

COPY --from=build /app/backend/dist ./backend/dist
COPY --from=build /app/frontend/dist ./frontend/dist

ENV PORT=3001
ENV PUID=99
ENV PGID=100
# Mount point for the music share (used as the safety boundary for file deletions)
ENV MUSIC_PATH=/music
# Root of the beets library inside the container. Set if beets returns relative paths
# or uses a subdirectory of MUSIC_PATH (e.g. /music/clean). Defaults to MUSIC_PATH if unset.
ENV BEETS_LIBRARY_PATH=
# The beets database, read directly (mount its folder read-only)
ENV BEETS_DB_PATH=/beets/library.db

EXPOSE 3001

CMD su-exec ${PUID}:${PGID} node backend/dist/index.js
