-- Bitácora filtrada por acción, sin recurso (ENG-244/245): las matrículas "a
-- revisar" del panel y el tope diario de consultas al REFEPS por registro. El
-- índice de ENG-165 empieza por `resource_id` y no sirve para eso.

-- CreateIndex
CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs"("action", "created_at" DESC);
