FROM python:3.12-alpine

ENV PYTHONUNBUFFERED=1 \
    DB_PATH=/data/nas-temp.db \
    HTTP_PORT=8080

WORKDIR /app
COPY app/ /app/

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=5s \
  CMD wget -qO- http://127.0.0.1:${HTTP_PORT}/api/current > /dev/null || exit 1

CMD ["python", "server.py"]
