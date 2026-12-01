FROM node:22-alpine
# ffmpeg dipakai untuk audio-fix (mp2 -> AAC), video tetap di-copy
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY . .
ENV PORT=8080 HOST=0.0.0.0
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
CMD ["node", "server.js"]
