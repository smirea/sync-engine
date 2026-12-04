import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineSchema } from "../../core/src/index.ts";

export const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  done: integer("done").notNull().default(0),
});

export const schema = defineSchema({ tables: { notes } });

/** The same notes with an owner, each owner a server of its own. */
export const owned = sqliteTable("owned", {
  id: text("id").primaryKey(),
  owner: text("owner").notNull(),
  title: text("title").notNull(),
});

export const sourcedSchema = defineSchema({ tables: { owned }, sources: { owned: "owner" } });
