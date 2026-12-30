# Sent with every response. A location that adds a header of its own drops the
# server's, so each such location includes this file again.
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Strict-Transport-Security "max-age=31536000" always;
# Only for pages, feeds and lists: nginx.conf says which.
add_header Cache-Control $ask_again;
