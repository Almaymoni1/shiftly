-- Local development only. Staging/production passwords come from Secret Manager.
ALTER ROLE app_user PASSWORD 'app_dev_only';
