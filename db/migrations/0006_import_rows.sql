-- 0006 Staging rows for the import preview (green / yellow / red, editable in place).
-- Rows live here until the batch is committed or abandoned; a nightly job deletes staging rows
-- of batches older than 7 days, so uploaded personal data is not kept longer than needed (PDPL).

CREATE TABLE import_rows (
  tenant_id  uuid NOT NULL,
  batch_id   uuid NOT NULL,
  row_no     int  NOT NULL,                 -- 1-based, as the user sees it in Excel (header = row 1)
  raw        jsonb NOT NULL,                -- original cells by field, after formula sanitising
  value      jsonb NOT NULL,                -- normalised values from validateEmployeeRow()
  status     text NOT NULL CHECK (status IN ('ok','warning','error')),
  issues     jsonb NOT NULL DEFAULT '[]'::jsonb,
  match_id   uuid,                          -- existing employee this row matches, if any
  edited     boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, batch_id, row_no),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES import_batches (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX import_rows_status ON import_rows (tenant_id, batch_id, status);

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows FOR ALL TO app_user
  USING (tenant_id = app.current_tenant()) WITH CHECK (tenant_id = app.current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON import_rows TO app_user;

-- Raw rows may contain national IDs / IBANs in clear text as uploaded; mask them in API
-- responses unless the viewer has employee.sensitive.read (done in ImportsService).
