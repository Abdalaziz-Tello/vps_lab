# lab-node-sample

A tiny Express app for the VPS lab (stage 2, Node and Docker tracks).
It listens on `process.env.PORT` or 3000.

Node track:

```sh
git clone https://github.com/example/lab-node-sample
cd lab-node-sample
npm install
npm run build
pm2 start server.js --name app
```

Docker track (the database is optional):

```sh
docker compose up -d
```

In both cases put nginx in front with `proxy_pass http://127.0.0.1:3000;`.
Change `POSTGRES_PASSWORD` in `compose.yaml` before you use it anywhere real.
