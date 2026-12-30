#!/bin/bash
# New client page on https://serbanserver.tail175d73.ts.net:8449 (Tailscale only). Run on the Mac.
#   test-address/up.sh          build and put it there
#   test-address/up.sh down     take it away
# The address itself is opened once, by Serban (it asks for the server password):
#   ssh -t serbanserver sudo tailscale serve --bg --https=8449 http://127.0.0.1:8105
# The live galleries (picpeak-frontend, picpeak-backend) are never touched.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${1:-}" = down ]; then
  ssh -n serbanserver 'docker rm -f picpeak-client-test'
  exit
fi
(cd frontend && VITE_API_URL=/api npx vite build --logLevel error)
ssh -n serbanserver 'mkdir -p ~/picpeak-client-test/html'
rsync -a --delete --exclude start.html frontend/dist/ serbanserver:picpeak-client-test/html/
rsync -a test-address/{nginx.conf,start.py,galleries.sql} serbanserver:picpeak-client-test/
ssh -n serbanserver 'set -e; cd ~/picpeak-client-test
  docker exec -i picpeak-postgres sh -c "psql -U \$POSTGRES_USER -d \$POSTGRES_DB -At" < galleries.sql | python3 start.py > html/start.html
  docker rm -f picpeak-client-test >/dev/null 2>&1 || true
  docker run -d --name picpeak-client-test --restart unless-stopped -m 64m --network picpeak_picpeak-network -p 127.0.0.1:8105:80 \
    -v $PWD/html:/usr/share/nginx/html:ro -v $PWD/nginx.conf:/etc/nginx/conf.d/default.conf:ro picpeak-frontend:latest >/dev/null
  sleep 2; docker exec picpeak-client-test nginx -t 2>&1 | tail -1; curl -s -o /dev/null -w "test address %{http_code}\n" http://127.0.0.1:8105/start.html'
