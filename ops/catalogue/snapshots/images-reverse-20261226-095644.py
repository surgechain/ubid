"""Put the product images back exactly as images-before-20261226-095644.json recorded them.

Admin API, no SQL. Run with --apply."""
exec(open('/home/administrator/mercur/ops/catalogue/images-reverse-lib.py').read())
restore_images('/home/administrator/mercur/ops/catalogue/snapshots/images-before-20261226-095644.json')
