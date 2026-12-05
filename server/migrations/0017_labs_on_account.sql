-- Labs experiments follow the account, not the browser (Canvas apps first).
ALTER TABLE app_user ADD COLUMN labs_canvas_apps INTEGER NOT NULL DEFAULT 0;
