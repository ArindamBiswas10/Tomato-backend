#!/bin/bash
BASE=http://localhost:3000
curl -s -X POST $BASE/api/eval/actors -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":0,"customers":0,"near":{"lat":26.9,"lng":94.6}}' > /tmp/r.json
R1=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/r.json")).riders[0].token')
R1ID=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/r.json")).riders[0].id')
R2=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/r.json")).riders[1].token')
R2ID=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/r.json")).riders[1].id')

ping() { curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/riders/$1/location \
  -H "Authorization: Bearer $2" -H 'Content-Type: application/json' -d "$3"; }

echo "--- 1. apni location (204)"
ping $R1ID $R1 '{"lat":26.9,"lng":94.6}'
echo "--- 2. doosre rider ki location (403)"
ping $R2ID $R1 '{"lat":26.9,"lng":94.6}'
echo "--- 3. galat lat (400)"
ping $R1ID $R1 '{"lat":999,"lng":94.6}'
echo "--- 4. bina token (401)"
curl -s -w " [HTTP %{http_code}]\n" -X POST $BASE/api/riders/$R1ID/location -d '{}'
ping $R2ID $R2 '{"lat":26.95,"lng":94.65}'
echo "R1ID=$R1ID"