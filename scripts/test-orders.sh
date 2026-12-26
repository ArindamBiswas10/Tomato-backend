#!/bin/bash
BASE=http://localhost:3000

# actors banao
curl -s -X POST $BASE/api/eval/actors -H 'Content-Type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":26.9,"lng":94.6}}' > /tmp/actors.json

CUST=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/actors.json")).customers[0].token')
REST=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/actors.json")).restaurants[0].token')
RID=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/actors.json")).restaurants[0].id')

KEY="k-$(date +%s)"   # har run mein nayi key

echo "--- order 1 (201 aana chahiye)"
curl -s -w "\nHTTP %{http_code}\n" -X POST $BASE/api/orders \
  -H "Authorization: Bearer $CUST" -H "Idempotency-Key: $KEY" -H 'Content-Type: application/json' \
  -d "{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Pizza\",\"price_cents\":25000,\"qty\":2}],\"drop\":{\"lat\":26.91,\"lng\":94.61}}"

echo "--- order 2, same key (200 aur SAME id aana chahiye)"
curl -s -w "\nHTTP %{http_code}\n" -X POST $BASE/api/orders \
  -H "Authorization: Bearer $CUST" -H "Idempotency-Key: $KEY" -H 'Content-Type: application/json' \
  -d "{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Pizza\",\"price_cents\":25000,\"qty\":2}],\"drop\":{\"lat\":26.91,\"lng\":94.61}}"