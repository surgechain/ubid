"""Put the category links back exactly as before-20261226-092520.json recorded them.

Goes through the Admin API, same as the change it undoes. No SQL.
Run it with --apply; without that it only prints what it would do.
"""
exec(open('/home/administrator/mercur/ops/catalogue/reverse-lib.py').read())
restore('/home/administrator/mercur/ops/catalogue/snapshots/before-20261226-092520.json')
