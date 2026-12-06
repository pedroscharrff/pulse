#!/bin/sh
# Com LITESTREAM_REPLICA_URL: restaura o banco da réplica se o volume estiver
# vazio (servidor novo, volume perdido) e sobe o Pulso sob o Litestream, que
# replica cada escrita. Sem ela: sobe o Pulso direto, como antes.
set -e

export PULSO_DB_PATH="${PULSO_DB_PATH:-/app/data/pulso.sqlite}"

if [ -n "$LITESTREAM_REPLICA_URL" ]; then
  litestream restore -config /etc/litestream.yml \
    -if-db-not-exists -if-replica-exists "$PULSO_DB_PATH"
  exec litestream replicate -config /etc/litestream.yml -exec "node server/index.mjs"
fi

exec node server/index.mjs
