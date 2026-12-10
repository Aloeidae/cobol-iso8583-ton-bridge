FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends gnucobol make \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

RUN make build-cobol && make test

EXPOSE 8583 8080
CMD ["npm", "--prefix", "bridge", "start"]
