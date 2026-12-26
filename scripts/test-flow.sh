#!/bin/bash
BASE=http://localhost:3000
SECRET=whsec_aiopen_r2_test

jget() { node -pe "JSON.parse(require('fs').readFileSync('$1')).$2"; }

curl -s -X POST $BASE/api/eval/actors -H 'Content-Type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":26.9,"lng":94.6}}' > /tmp/a.json
CUST=$(jget /tmp/a.json 'customers[0].token')
REST=$(jget /tmp/a.json 'restaurants[0].token')
RID=$(jget /tmp/a.json 'restaurants[0].id')

curl -s -X POST $BASE/api/orders \
  -H "Authorization: Bearer $CUST" -H "Idempotency-Key: k-$(date +%s)" -H 'Content-Type: application/json' \
  -d "{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Pizza\",\"price_cents\":25000,\"qty\":2}],\"drop\":{\"lat\":26.91,\"lng\":94.61}}" > /tmp/o.json
ORDER=$(jget /tmp/o.json id)
echo "order: $ORDER"

status() {  # $1=token $2=status
  curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/orders/$ORDER/status \
    -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -d "{\"status\":\"$2\"}"
}
hook() {  # $1=event id $2=timestamp
  BODY="{\"id\":\"$1\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER\",\"amount\":50000}}"
  SIG=$(printf '%s.%s' "$2" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
  curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/payments/webhook \
    -H "X-Signature: t=$2,v1=$SIG" -H 'Content-Type: application/json' -d "$BODY"
}

echo "--- 1. payment se pehle ACCEPT (409 PAYMENT_REQUIRED)"
status $REST ACCEPTED
echo "--- 2. forged signature (401)"
curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/payments/webhook -H 'X-Signature: t=1,v1=abc' -d '{}'
echo "--- 3. purana timestamp (401 STALE)"
hook evt_old_$ORDER $(( $(date +%s) - 1000 ))
echo "--- 4. sahi webhook (200 duplicate:false)"
EVT=evt_$ORDER
hook $EVT $(date +%s)
echo "--- 5. same event dobara (200 duplicate:true)"
hook $EVT $(date +%s)
echo "--- 6. customer READY karne ki koshish (403 ya 409)"
status $CUST READY
echo "--- 7. ACCEPTED (200)"
status $REST ACCEPTED
echo "--- 8. ACCEPTED se seedha DELIVERED (409 ILLEGAL_TRANSITION)"
status $REST DELIVERED
echo "--- 9. READY (200)"
status $REST READY
echo "--- 10. CANCEL READY ke baad (200 CANCELLED)"
status $CUST CANCELLED
echo "--- 11. cancelled se wapas READY (409)"
status $REST READY