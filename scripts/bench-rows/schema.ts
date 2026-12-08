import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSchema } from "../../packages/core/src/index.ts";

export const entries = sqliteTable("entries", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  body: text("body"),
  kind: text("kind").notNull().default("note"),
  done: integer("done").notNull().default(0),
  updated: integer("updated").notNull().default(0),
});

export const schema = defineSchema({ tables: { entries } });
