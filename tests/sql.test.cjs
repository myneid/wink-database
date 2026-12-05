'use strict';
// node tests/sql.test.cjs
const assert = require('assert');
const SQL = require('../sql.js');
let count = 0;
const eq = (a, b, note) => { assert.deepStrictEqual(a, b, note); count++; };

// Splitting.
eq(SQL.split("SELECT 1; SELECT 'a;b'; -- c;\nSELECT `x;y`").map(s => s.sql), ["SELECT 1", "SELECT 'a;b'", "-- c;\nSELECT `x;y`"]);
eq(SQL.split("SELECT 'it\\'s; fine'; /* ; */ SELECT 2;").map(s => s.sql), ["SELECT 'it\\'s; fine'", "/* ; */ SELECT 2"]);
eq(SQL.split("  \n-- only a comment\n").length, 0);
const proc = "DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END//\nDELIMITER ;\nCALL p();";
eq(SQL.split(proc).map(s => s.sql), ["CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", "CALL p()"]);
const text = "SELECT 1;\n\nSELECT 2;\nSELECT 3";
eq(SQL.statementAt(text, 0).sql, 'SELECT 1');
eq(SQL.statementAt(text, 12).sql, 'SELECT 2');
eq(SQL.statementAt(text, text.length).sql, 'SELECT 3');
eq(SQL.statementAt(text, 9).sql, 'SELECT 1');

// Scan round-trips.
for (const s of [text, proc, "SELECT \"a\"\"b\", x--y FROM t # c\n WHERE ?", "select 0x1F, 1.5e3, @v"]) {
  eq(SQL.scan(s).map(t => t.text).join(''), s);
}
eq(SQL.scan("select count(*) from t").filter(t => t.type === 'function').map(t => t.text), ['count']);

// Writes and risks.
eq(SQL.isWrite("  /* hi */ select 1"), false);
eq(SQL.isWrite("WITH x AS (SELECT 1) SELECT * FROM x"), false);
eq(SQL.isWrite("update t set a=1"), true);
assert(SQL.risk("DELETE FROM t")); assert(!SQL.risk("DELETE FROM t WHERE id=1")); assert(SQL.risk("drop table t")); count += 3;
assert(!SQL.risk("UPDATE t SET note='where' WHERE id = 2")); count++;
assert(SQL.risk("UPDATE t SET note='where'")); count++;

// Quoting.
eq(SQL.ident('we`ird'), '`we``ird`');
eq(SQL.literal("it's\n"), "'it\\'s\\n'");
eq(SQL.inline("SELECT ? , '?' , ?", [1, null]), "SELECT 1 , '?' , NULL");

// Filters.
eq(SQL.filterClause({ column: 'name', op: 'contains', value: '50%_off' }, []), { sql: 'CAST(`name` AS CHAR) LIKE ?', params: ['%50\\%\\_off%'] });
eq(SQL.filterClause({ column: 'id', op: 'in', value: '1, 2,3' }, []), { sql: '`id` IN (?, ?, ?)', params: ['1', '2', '3'] });
eq(SQL.filterClause({ column: 'id', op: 'between', value: '1 and 5' }, []), { sql: '`id` BETWEEN ? AND ?', params: ['1', '5'] });
eq(SQL.whereClause([{ column: '*', op: '=', value: 'x' }, { column: 'a', op: 'null' }, { column: 'b', op: '=', value: 1, enabled: false }], ['a', 'b']),
  { sql: ' WHERE (`a` = ? OR `b` = ?) AND `a` IS NULL', params: ['x', 'x'] });
eq(SQL.whereClause([], ['a']), { sql: '', params: [] });

// Grid edits.
eq(SQL.changeStatements('shop', 'tags', [
  { kind: 'insert', values: { name: 'n', color: { $expr: 'DEFAULT' } } },
  { kind: 'update', key: { id: '4', other: null }, values: { name: 'Ada L', note: null } },
  { kind: 'delete', key: { id: '9' } }]), [
  { sql: 'DELETE FROM `shop`.`tags` WHERE `id` = ?', params: ['9'] },
  { sql: 'UPDATE `shop`.`tags` SET `name` = ?, `note` = ? WHERE `id` = ? AND `other` IS NULL', params: ['Ada L', null, '4'] },
  { sql: 'INSERT INTO `shop`.`tags` (`name`, `color`) VALUES (?, DEFAULT)', params: ['n'] }]);
eq(SQL.changeStatements('', 't', [{ kind: 'delete', key: { a: '1' } }], { limitOne: true })[0].sql, 'DELETE FROM `t` WHERE `a` = ? LIMIT 1');

// Export.
eq(SQL.csv(['a', 'b'], [['x,y', null], ['say "hi"', { $t: 'long', n: 9 }]]), 'a,b\n"x,y",\n"say ""hi""",long');
eq(SQL.json(['a'], [[null], ['1']]), '[\n  {\n    "a": null\n  },\n  {\n    "a": "1"\n  }\n]');
eq(SQL.inserts('', 't', ['a', 'b'], [['1', { $b: 'iVA=', n: 2 }]]), "INSERT INTO `t` (`a`, `b`) VALUES\n  ('1', X'8950');");
eq(SQL.format("select a, b from t left join u on t.id=u.id where a=1 and b=2 order by a"),
  "SELECT a, b\nFROM t\nLEFT JOIN u\n  ON t.id=u.id\nWHERE a=1\n  AND b=2\nORDER BY a\n");

// PostgreSQL.
SQL.setDialect('postgres');
eq(SQL.ident('we"ird'), '"we""ird"');
eq(SQL.qualified('public', 'orders'), '"public"."orders"');
eq(SQL.literal("it's \\ fine"), "'it''s \\ fine'");
eq(SQL.split("CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$; SELECT 'C:\\'; SELECT 2").map(s => s.sql),
  ["CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$", "SELECT 'C:\\'", "SELECT 2"]);
eq(SQL.split("DO $body$ BEGIN PERFORM 1; END $body$; SELECT $1, E'a\\';b'; SELECT 3").map(s => s.sql),
  ["DO $body$ BEGIN PERFORM 1; END $body$", "SELECT $1, E'a\\';b'", "SELECT 3"]);
eq(SQL.split("SELECT 1 /* a /* nested; */ still; */; SELECT 2 # 3; SELECT \"a;b\"").map(s => s.sql),
  ["SELECT 1 /* a /* nested; */ still; */", "SELECT 2 # 3", "SELECT \"a;b\""]);
eq(SQL.split("DELIMITER //\nSELECT 1").length, 1, 'DELIMITER is MySQL client syntax');
eq(SQL.scan('"col"').map(t => t.type), ['ident']);
eq(SQL.filterClause({ column: 'name', op: 'contains', value: '50%' }, []), { sql: 'CAST("name" AS TEXT) ILIKE ?', params: ['%50\\%%'] });
eq(SQL.filterClause({ column: '*', op: '=', value: 'x' }, ['id']), { sql: '(CAST("id" AS TEXT) = ?)', params: ['x'] });
eq(SQL.filterClause({ column: 'id', op: '=', value: '5' }, []), { sql: '"id" = ?', params: ['5'] });
eq(SQL.filterClause({ column: 'n', op: 'regexp', value: '^a' }, []).sql, 'CAST("n" AS TEXT) ~* ?');
eq(SQL.filterClause({ column: 'n', op: 'empty' }, []).sql, `("n" IS NULL OR CAST("n" AS TEXT) = '')`);
eq(SQL.changeStatements('public', 't', [{ kind: 'insert', values: {} }, { kind: 'delete', key: { id: '1' } }]),
  [{ sql: 'DELETE FROM "public"."t" WHERE "id" = ?', params: ['1'] }, { sql: 'INSERT INTO "public"."t" DEFAULT VALUES', params: [] }]);

// SQLite.
SQL.setDialect('sqlite');
eq(SQL.filterClause({ column: 'name', op: 'starts', value: 'a_' }, []), { sql: `CAST("name" AS TEXT) LIKE ? ESCAPE '\\'`, params: ['a\\_%'] });
const trigger = 'CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO b VALUES (1); UPDATE c SET x = 1; END; SELECT 1';
eq(SQL.split(trigger).map(s => s.sql), ['CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO b VALUES (1); UPDATE c SET x = 1; END', 'SELECT 1']);
eq(SQL.split('BEGIN; INSERT INTO t VALUES (1); COMMIT').length, 3, 'BEGIN outside a trigger');
eq(SQL.split("SELECT $a, '$$;'; SELECT 2").length, 2, 'no dollar quotes in SQLite');
SQL.setDialect('mysql');
eq(SQL.ident('a`b'), '`a``b`');

// Dialects: SQL the app builds from structure dialogs.
global.SQL = SQL;
const Dialects = require('../dialects.js');
const spec = { name: 'total', type: 'numeric(12,2)', nullable: false, defaultMode: 'value', defaultValue: '0', auto: false, comment: '', position: '' };
eq(Dialects.mysql.columnSQL('shop', 'orders', null, { ...spec, type: 'decimal(12,2)', position: 'after:id' }),
  "ALTER TABLE `shop`.`orders` ADD COLUMN `total` decimal(12,2) NOT NULL DEFAULT '0' AFTER `id`");
SQL.setDialect('postgres');
const existing = { name: 'total', type: 'numeric(10,2)', nullable: false, default: '0', comment: '', extra: '', autoIncrement: false };
eq(Dialects.postgres.columnSQL('public', 'orders', existing, { ...spec, name: 'amount', defaultMode: 'expr', defaultValue: '0', comment: 'Money' }),
  'ALTER TABLE "public"."orders" RENAME COLUMN "total" TO "amount";\nALTER TABLE "public"."orders" ALTER COLUMN "amount" TYPE numeric(12,2) USING "amount"::numeric(12,2);\n'
  + `COMMENT ON COLUMN "public"."orders"."amount" IS 'Money'`);
eq(Dialects.postgres.columnSQL('public', 'orders', existing, { ...spec, type: 'numeric(10,2)', defaultMode: 'expr', defaultValue: '0' }), null, 'no changes');
eq(Dialects.postgres.columnSQL('public', 'orders', null, { ...spec, name: 'id2', type: 'bigint', auto: true, defaultMode: 'none' }),
  'ALTER TABLE "public"."orders" ADD COLUMN "id2" bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL');
eq(Dialects.postgres.columnSQL('public', 'orders', { ...existing, nullable: true, default: null }, { ...spec, type: 'numeric(10,2)', nullable: true, defaultMode: 'null' }), null, 'DEFAULT NULL is no default');
eq(Dialects.postgres.indexSQL('public', 'orders', 'UNIQUE INDEX', 'orders_x_idx', ['a', 'b']), 'CREATE UNIQUE INDEX "orders_x_idx" ON "public"."orders" ("a", "b")');
SQL.setDialect('sqlite');
eq(Dialects.sqlite.columnSQL('main', 't', { name: 'a' }, { ...spec, name: 'b' }), 'ALTER TABLE "main"."t" RENAME COLUMN "a" TO "b"');
eq(Dialects.sqlite.columnSQL('main', 't', { name: 'a' }, { ...spec, name: 'a', type: 'TEXT' }), null);
eq(Dialects.sqlite.indexSQL('main', 't', 'INDEX', 't_a_idx', ['a']), 'CREATE INDEX "main"."t_a_idx" ON "t" ("a")');
eq(Dialects.sqlite.explain('SELECT 1'), 'EXPLAIN QUERY PLAN SELECT 1');
SQL.setDialect('mysql');

console.log(`PASS: ${count} SQL helper checks.`);
