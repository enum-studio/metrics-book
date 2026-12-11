DROP INDEX "catalog_edge_model_reads_idx";--> statement-breakpoint
DROP INDEX "catalog_node_masking_idx";--> statement-breakpoint
ALTER TABLE "catalog_node" DROP COLUMN "masking";
