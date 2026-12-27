#!/bin/bash
BASE=http://localhost:3000; SECRET=whsec_aiopen_r2_test
jget() { node -pe "JSON.parse(require('fs').readFileSync('$1')).$2"; }

curl -s -X POST $BASE/api/eval/actors -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":26.9,"lng":94.6}}' > /tmp/d.json
CUST=$(jget /tmp/d.json 'customers[0].token'); REST=$(jget /tmp/d.json 'restaurants[0].token')
RID=$(jget /tmp/d.json 'restaurants[0].id')
R1=$(jget /tmp/d.json 'riders[0].token'); R1ID=$(jget /tmp/d.json 'riders[0].id')
R2=$(jget /tmp/d.json 'riders[1].token'); R2ID=$(jget /tmp/d.json 'riders[1].id')

for P in "$R1ID $R1" "$R2ID $R2"; do set -- $P
  curl -s -X POST $BASE/api/riders/$1/location -H "Authorization: Bearer $2" \
    -H 'Content-Type: application/json' -d '{"lat":26.9,"lng":94.6}'; done

curl -s -X POST $BASE/api/orders -H "Authorization: Bearer $CUST" -H "Idempotency-Key: k-$(date +%s)" \
  -H 'Content-Type: application/json' \
  -d "{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Pizza\",\"price_cents\":25000,\"qty\":2}],\"drop\":{\"lat\":26.91,\"lng\":94.61}}" > /tmp/do.json
ORDER=$(jget /tmp/do.json id)

T=$(date +%s); BODY="{\"id\":\"evt_$ORDER\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER\",\"amount\":50000}}"
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl -s -o /dev/null -X POST $BASE/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -d "$BODY"

for S in ACCEPTED READY; do
  curl -s -o /dev/null -X POST $BASE/api/orders/$ORDER/status -H "Authorization: Bearer $REST" \
    -H 'Content-Type: application/json' -d "{\"status\":\"$S\"}"; done
sleep 3

for P in "$R1ID $R1" "$R2ID $R2"; do set -- $P
  OID=$(curl -s $BASE/api/riders/$1/offers -H "Authorization: Bearer $2" \
    | node -pe 'const o=JSON.parse(require("fs").readFileSync(0)).offers[0]; o?o.offer_id:""')
  if [ -n "$OID" ]; then
    echo "--- rider $1 ko offer mili: accept (200)"
    curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/riders/$1/offers/$OID/accept -H "Authorization: Bearer $2"
    echo "--- dobara accept (409)"
    curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/riders/$1/offers/$OID/accept -H "Authorization: Bearer $2"
  fi
done
echo "--- order (rider_id set hona chahiye)"
curl -s $BASE/api/orders/$ORDER -H "Authorization: Bearer $CUST"; echo

echo "--- track (3 second ka stream)"
curl -s -N -m 3 "$BASE/api/orders/$ORDER/track" -H "Authorization: Bearer $CUST"

echo "--- support: where"
curl -s -X POST $BASE/api/support/ask -H "Authorization: Bearer $CUST" -H 'Content-Type: application/json' \
  -d "{\"order_id\":\"$ORDER\",\"question\":\"Where is my order?\"}"; echo
echo "--- support: why late"
curl -s -X POST $BASE/api/support/ask -H "Authorization: Bearer $CUST" -H 'Content-Type: application/json' \
  -d "{\"order_id\":\"$ORDER\",\"question\":\"Why is my order late?\"}"; echo
echo "--- support: order jo exist nahi karta (404, kuch invent nahi)"
curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/support/ask -H "Authorization: Bearer $CUST" -H 'Content-Type: application/json' \
  -d '{"order_id":"00000000-0000-0000-0000-000000000000","question":"Where is my order?"}'