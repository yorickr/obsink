#!/usr/bin/env bash
set -euo pipefail

base=http://localhost:1411
key="X-API-Key: dev-only-pocket-id-static-api-key"
json="Content-Type: application/json"
out="$(dirname "$0")/oidc.env"

if ! curl -sf -H "$key" "$base/api/admin/clients/obsink" >/dev/null; then
  curl -sf -X POST -H "$key" -H "$json" "$base/api/admin/clients" -d '{
    "id": "obsink",
    "name": "obsink dev",
    "callbackURLs": ["obsidian://obsink/oauth", "http://127.0.0.1:*/callback"],
    "isPublic": true,
    "pkceEnabled": true
  }' >/dev/null
fi

user=$(curl -sf -H "$key" "$base/api/admin/users?search=dev" | jq -r '.data[] | select(.username == "dev") | .id')
if [ -z "$user" ]; then
  user=$(curl -sf -X POST -H "$key" -H "$json" "$base/api/admin/users" -d '{
    "username": "dev",
    "email": "dev@example.com",
    "firstName": "Dev",
    "lastName": "User",
    "displayName": "Dev User",
    "isAdmin": true
  }' | jq -r .id)
fi

echo "OBSINK_OIDC_ALLOWED_SUBS=$user" > "$out"

token=$(curl -sf -X POST -H "$key" -H "$json" "$base/api/admin/users/$user/one-time-access-token" -d '{"ttl":"1h"}' | jq -r .token)
echo "Pocket ID login for user dev (valid 1 hour): $base/lc/$token"
