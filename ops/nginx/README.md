# nginx for ubid.surgechain.io

`/etc/nginx/sites-available/ubid.surgechain.io` was untracked. It is captured here
so an edit made only in `/etc` cannot be silently lost by a redeploy — the repo copy
is the source of truth.

Install:

    sudo cp ops/nginx/mercur-proxy.conf        /etc/nginx/snippets/
    sudo cp ops/nginx/ubid.surgechain.io.conf  /etc/nginx/sites-available/ubid.surgechain.io
    sudo nginx -t && sudo systemctl reload nginx

Routing: the storefront (Next.js :3000) owns `/`. Every prefix proxied to the
Medusa/Mercur API (:9000) must be listed explicitly.

`^~ /ubid/` carries the Shopify connector's two PUBLIC endpoints — the OAuth
callback and the webhook receiver. Shopify calls these from the internet; without
this block they fall through to Next.js, get 307'd to a locale path and 404.
The TLS lines are Certbot-managed; re-check them after a certificate renewal.
