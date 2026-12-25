import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

// The function guards what a person may save, so the shortcut may accept no name
// the view would refuse, and refuse none it holds.
it("answers for a time zone what the view alone answers, before and after", async () => {
  await withMigrationDatabase(
    "utc_zone_round_trip",
    "0165_paused",
    async ({ owner, migrateUp }) => {
      const zones = [
        "UTC",
        "utc",
        " UTC",
        "Etc/UTC",
        "Europe/Copenhagen",
        "EST",
        "CEST",
        "UTC+3",
        "not/a_zone",
        "",
        null,
      ];
      const asked = async () =>
        (
          await owner.query<{
            zone: string | null;
            said: boolean;
            held: boolean;
          }>(
            `select zone, public.notification_timezone_valid(zone) as said,
                exists(select from pg_timezone_names where name=zone) as held
              from unnest($1::text[]) zone`,
            [zones],
          )
        ).rows;
      const source = async () =>
        (
          await owner.query<{ prosrc: string }>(
            "select prosrc from pg_proc where oid='public.notification_timezone_valid(text)'::regprocedure",
          )
        ).rows[0]?.prosrc;
      // Through 0165: the helper hands over an empty database.
      await migrateUp();
      const before = await source();
      for (const row of await asked())
        expect(row.said, String(row.zone)).toBe(row.held);
      await owner.query(await readFile("drizzle/0166_utc_zone.sql", "utf8"));
      for (const row of await asked())
        expect(row.said, String(row.zone)).toBe(row.held);
      expect((await asked())[0]).toEqual({
        zone: "UTC",
        said: true,
        held: true,
      });
      expect(await source()).toContain("zone='UTC'");

      await owner.query(
        await readFile("drizzle/down/0166_utc_zone.sql", "utf8"),
      );
      expect((await source())?.trim()).toBe(before?.trim());
      for (const row of await asked())
        expect(row.said, String(row.zone)).toBe(row.held);
    },
  );
}, 120_000);
