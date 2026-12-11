# lab-static-sample

A one-page static site for the VPS lab (stage 2, static track).

Deploy it on an Ubuntu server with nginx:

```sh
git clone https://github.com/example/lab-static-sample
sudo mkdir -p /var/www/site
sudo cp -r lab-static-sample/* /var/www/site/
```

Then write a site in `/etc/nginx/sites-available/` with `root /var/www/site;`,
link it into `sites-enabled`, run `sudo nginx -t` and `sudo systemctl reload nginx`.
