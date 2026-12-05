'use strict';
/* global SQL */
// What differs between MySQL/MariaDB, PostgreSQL and SQLite: catalog queries,
// structure editing and a few statements. app.js talks to the open
// connection's dialect through `D` and never writes engine-specific SQL itself.
//
// A dialect's "database" is what qualifies a table name: a MySQL database, a
// PostgreSQL schema (the connection opens one PostgreSQL database; others are
// reached by reconnecting with USE), or SQLite's main.
//
// Every catalog function returns plain objects:
//   table:  {name, view, type, engine, rows, size, comment}
//   column: {table, name, type, dataType, nullable, default, key: PRI|UNI|MUL|'', extra, comment,
//            charset, collation, autoIncrement, generated, enum}
//   index:  {name, unique, primary, type, comment, columns: [], drop: sql | null}
//   foreign key: {name, columns: [], rdb, rtable, rcolumns: [], onUpdate, onDelete, drop: sql | null}

(function (root) {
  const ident = n => SQL.ident(n);
  const qualified = (db, t) => SQL.qualified(db, t);
  const lit = v => SQL.literal(v);

  const parseEnum = type => {
    const m = /^enum\((.*)\)$/i.exec(type || '');
    return m ? [...m[1].matchAll(/'((?:[^']|'')*)'/g)].map(x => x[1].replaceAll("''", "'").replaceAll('\\\\', '\\')) : null;
  };

  const RULES = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };

  // ============================================================ MySQL / MariaDB

  const MYSQL_COLUMNS = `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT,
  CHARACTER_SET_NAME, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?`;

  const mysql = {
    kind: 'mysql',
    schemaWord: 'database',
    defaultPort: 3306,
    limitOne: true,               // UPDATE … LIMIT 1 for tables without a key
    columnPosition: true, columnComment: true, columnEdit: 'full', autoLabel: 'Auto increment',
    indexKinds: ['INDEX', 'UNIQUE INDEX', 'FULLTEXT INDEX', 'PRIMARY KEY'],
    foreignKeys: true, duplicate: true, renameViews: true,
    columnTypes: ['int', 'int unsigned', 'bigint unsigned', 'tinyint(1)', 'decimal(10,2)', 'varchar(255)', 'char(36)', 'text', 'mediumtext', 'longtext', 'json',
      'datetime', 'timestamp', 'date', 'time', 'blob', 'enum(\'a\',\'b\')', 'boolean', 'double', 'float'],
    newTable: `CREATE TABLE \`new_table\` (
  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  \`name\` VARCHAR(255) NOT NULL,
  \`created_at\` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`,
    server: version => (/mariadb/i.test(version) ? 'MariaDB ' : 'MySQL ') + version.replace(/-.*$/, ''),

    async databases(q) {
      const r = await q('SHOW DATABASES', [], { maxRows: 10000 });
      return { schemas: r.rows.map(row => row[0]), others: [] };
    },
    async current(q) { return (await q('SELECT DATABASE()')).rows[0][0] || ''; },
    async use(q, name) { await q('USE ' + ident(name)); return name; },
    changesDatabase: sql => SQL.firstWord(sql) === 'USE',

    async tables(q, db) {
      const t = await q(`SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH, TABLE_COMMENT
      FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`, [db], { maxRows: 50000 });
      return t.rows.map(([name, type, engine, rows, size, comment]) => ({
        name, view: type === 'VIEW', type, engine, rows: rows === null ? null : Number(rows), size: Number(size || 0), comment }));
    },
    async columns(q, db, table) {
      const r = table
        ? await q(MYSQL_COLUMNS + ' AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [db, table], { maxRows: 5000 })
        : await q(MYSQL_COLUMNS + ' ORDER BY TABLE_NAME, ORDINAL_POSITION', [db], { maxRows: 50000, maxCell: 1024 });
      return r.rows.map(([table, name, type, dataType, nullable, def, key, extra, comment, charset, collation]) => ({
        table, name, type, dataType, nullable: nullable === 'YES', default: def, key, extra: extra || '', comment: comment || '', charset, collation,
        autoIncrement: /auto_increment/i.test(extra || ''), generated: /\b(VIRTUAL|STORED) GENERATED\b/i.test(extra || ''), enum: parseEnum(type),
        expressionDefault: /DEFAULT_GENERATED/i.test(extra || ''),
      }));
    },
    async routines(q, db) {
      const r = await q('SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME', [db], { maxRows: 10000 });
      return r.rows.map(([name, type]) => ({ name, type }));
    },
    async routineSource(q, db, routine) {
      const r = await q(`SHOW CREATE ${routine.type} ${qualified(db, routine.name)}`, [], { maxCell: 1 << 20 });
      const body = r.rows[0][2];
      return 'DELIMITER //\n' + (body ? SQL.plain(body) : '-- You need more privileges to see this definition.') + ' //\nDELIMITER ;\n';
    },
    dropRoutine: (db, r) => `DROP ${r.type} ${qualified(db, r.name)}`,
    async createStatement(q, db, item) {
      const r = await q(`SHOW CREATE ${item.view ? 'VIEW' : 'TABLE'} ${qualified(db, item.name)}`, [], { maxCell: 1 << 20 });
      return SQL.plain(r.rows[0][1]) + ';';
    },
    rename: (db, item, name) => `RENAME TABLE ${qualified(db, item.name)} TO ${qualified(db, name)}`,
    duplicateStructure: (db, item, name) => `CREATE TABLE ${qualified(db, name)} LIKE ${qualified(db, item.name)}`,
    truncate: (db, item) => `TRUNCATE TABLE ${qualified(db, item.name)}`,
    explain: sql => /^\s*explain\b/i.test(sql) ? sql : 'EXPLAIN ' + sql,

    async references(q, db, table, column, outgoing) {
      const r = await q(outgoing
        ? `SELECT REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`
        : `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
           WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ? AND REFERENCED_COLUMN_NAME = ?`, [db, table, column]);
      return r.rows;
    },

    async structure(q, db, name, view) {
      const t = qualified(db, name);
      const stats = await q(`SELECT ENGINE, TABLE_ROWS, AVG_ROW_LENGTH, DATA_LENGTH, INDEX_LENGTH, AUTO_INCREMENT, CREATE_TIME, UPDATE_TIME, TABLE_COLLATION, TABLE_COMMENT
          FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [db, name]);
      const indexes = view ? { rows: [] } : await q(`SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART, INDEX_TYPE, INDEX_COMMENT FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`, [db, name]);
      const fks = view ? { rows: [] } : await q(`SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE
          FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
            ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
          WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, [db, name]);
      const ddl = await q(`SHOW CREATE ${view ? 'VIEW' : 'TABLE'} ${t}`, [], { maxCell: 1 << 20 });
      const s = stats.rows[0] || [];
      const indexMap = new Map();
      for (const [iname, nonUnique, col, sub, type, comment] of indexes.rows) {
        if (!indexMap.has(iname)) {
          indexMap.set(iname, { name: iname, unique: nonUnique === '0', primary: iname === 'PRIMARY', type, comment, columns: [],
            drop: `ALTER TABLE ${t} ${iname === 'PRIMARY' ? 'DROP PRIMARY KEY' : 'DROP INDEX ' + ident(iname)}` });
        }
        indexMap.get(iname).columns.push(col + (sub ? `(${sub})` : ''));
      }
      return {
        comment: s[9],
        info: view ? [['Type', 'View']] : [
          ['Engine', s[0]], ['Rows (estimate)', s[1] === null || s[1] === undefined ? '—' : Number(s[1]).toLocaleString()], ['Data', { bytes: s[3] }], ['Indexes', { bytes: s[4] }],
          ['Avg row', { bytes: s[2] }], ['Next auto-increment', s[5] ?? '—'], ['Collation', s[8]], ['Created', s[6] || '—'], ['Updated', s[7] || '—']],
        indexes: [...indexMap.values()],
        foreignKeys: groupForeignKeys(fks.rows, fk => `ALTER TABLE ${t} DROP FOREIGN KEY ${ident(fk)}`),
        ddl: SQL.plain(ddl.rows[0]?.[1] ?? '') + ';',
      };
    },

    dropColumn: (db, table, column) => `ALTER TABLE ${qualified(db, table)} DROP COLUMN ${ident(column)}`,
    /** spec: {name, type, nullable, defaultMode: none|null|value|expr, defaultValue, auto, comment, position} */
    columnSQL(db, table, existing, spec) {
      const parts = [ident(spec.name), spec.type];
      if (existing?.collation && spec.type === existing.type && existing.charset) parts.push(`CHARACTER SET ${existing.charset} COLLATE ${existing.collation}`);
      parts.push(spec.nullable ? 'NULL' : 'NOT NULL');
      if (spec.defaultMode === 'null') parts.push('DEFAULT NULL');
      if (spec.defaultMode === 'value') parts.push('DEFAULT ' + lit(spec.defaultValue));
      if (spec.defaultMode === 'expr' && spec.defaultValue.trim()) parts.push('DEFAULT ' + (/^[\w() ]+$/.test(spec.defaultValue.trim()) && !/^\(/.test(spec.defaultValue.trim()) ? spec.defaultValue.trim() : `(${spec.defaultValue.trim()})`));
      const onUpdate = /on update (\S+(?:\(\d*\))?)/i.exec(existing?.extra || '');
      if (onUpdate) parts.push('ON UPDATE ' + onUpdate[1]);
      if (spec.auto) parts.push('AUTO_INCREMENT');
      if (spec.comment) parts.push('COMMENT ' + lit(spec.comment));
      if (spec.position) parts.push(spec.position === 'FIRST' ? 'FIRST' : 'AFTER ' + ident(spec.position.replace(/^after:/, '')));
      return `ALTER TABLE ${qualified(db, table)} ${existing ? 'CHANGE COLUMN ' + ident(existing.name) : 'ADD COLUMN'} ${parts.join(' ')}`;
    },
    indexSQL(db, table, kind, name, columns) {
      const t = qualified(db, table);
      const list = columns.map(ident).join(', ');
      return kind === 'PRIMARY KEY' ? `ALTER TABLE ${t} ADD PRIMARY KEY (${list})` : `ALTER TABLE ${t} ADD ${kind} ${ident(name)} (${list})`;
    },
    foreignKeySQL: (db, table, fk) => `ALTER TABLE ${qualified(db, table)} ADD ${fk.name ? 'CONSTRAINT ' + ident(fk.name) + ' ' : ''}FOREIGN KEY (${ident(fk.column)}) REFERENCES ${ident(fk.rtable)} (${ident(fk.rcolumn)}) ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`,
  };

  function groupForeignKeys(rows, drop) {
    const map = new Map();
    for (const [name, col, rdb, rtable, rcol, onUpdate, onDelete] of rows) {
      if (!map.has(name)) map.set(name, { name, columns: [], rdb, rtable, rcolumns: [], onUpdate: RULES[onUpdate] || onUpdate, onDelete: RULES[onDelete] || onDelete, drop: drop?.(name) ?? null });
      map.get(name).columns.push(col); map.get(name).rcolumns.push(rcol);
    }
    return [...map.values()];
  }

  // ============================================================ PostgreSQL

  const PG_RELATIONS = `FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`;
  const PG_COLUMNS = `SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod), t.typname,
    CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END, pg_get_expr(d.adbin, d.adrelid),
    CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p' AND a.attnum = ANY (k.conkey)) THEN 'PRI'
         WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'u' AND k.conkey = ARRAY[a.attnum]) THEN 'UNI'
         WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND a.attnum = ANY (k.conkey)) THEN 'MUL'
         ELSE '' END,
    CASE WHEN a.attidentity = 'a' THEN 'identity always' WHEN a.attidentity = 'd' THEN 'identity' WHEN a.attgenerated = 's' THEN 'generated stored'
         WHEN pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%' THEN 'serial' ELSE '' END,
    col_description(c.oid, a.attnum),
    CASE WHEN t.typtype = 'e' THEN (SELECT string_agg(quote_literal(e.enumlabel), ',' ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid) END,
    (SELECT collname FROM pg_catalog.pg_collation co WHERE co.oid = a.attcollation AND co.collname <> 'default')
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = ? AND c.relkind IN ('r', 'v', 'm', 'p', 'f') AND a.attnum > 0 AND NOT a.attisdropped`;

  const postgres = {
    kind: 'postgres',
    schemaWord: 'schema',
    defaultPort: 5432,
    limitOne: false,
    columnPosition: false, columnComment: true, columnEdit: 'full', autoLabel: 'Identity',
    indexKinds: ['INDEX', 'UNIQUE INDEX', 'PRIMARY KEY'],
    foreignKeys: true, duplicate: true, renameViews: true,
    columnTypes: ['integer', 'bigint', 'smallint', 'numeric(10,2)', 'text', 'varchar(255)', 'boolean', 'uuid', 'jsonb', 'json', 'timestamptz',
      'timestamp', 'date', 'time', 'interval', 'bytea', 'double precision', 'real', 'inet', 'text[]', 'integer[]'],
    newTable: `CREATE TABLE "new_table" (
  "id" bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  "name" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz
);
`,
    server: version => 'PostgreSQL ' + version.split(' ')[0],

    async databases(q) {
      const schemas = await q(`SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' ORDER BY nspname`, [], { maxRows: 10000 });
      let others = [];
      try {
        const r = await q('SELECT datname FROM pg_catalog.pg_database WHERE datallowconn AND NOT datistemplate AND datname <> current_database() ORDER BY datname', [], { maxRows: 10000 });
        others = r.rows.map(row => row[0]);
      } catch { /* not allowed to list databases */ }
      return { schemas: schemas.rows.map(row => row[0]), others };
    },
    async current(q) { return (await q('SELECT current_schema()')).rows[0][0] || ''; },
    /** A schema: puts it first on the search path. {database} reconnects to another database. */
    async use(q, name, { database = false } = {}) {
      if (database) { await q('USE ' + ident(name)); return postgres.current(q); }
      await q(`SET search_path TO ${ident(name)}${name === 'public' ? '' : ', public'}`);
      return name;
    },
    changesDatabase: sql => SQL.firstWord(sql) === 'USE' || /^\s*set\s+(?:session\s+|local\s+)?search_path\b/i.test(sql),

    async tables(q, db) {
      const r = await q(`SELECT c.relname, CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'BASE TABLE' END,
        CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, pg_total_relation_size(c.oid), obj_description(c.oid, 'pg_class')
        ${PG_RELATIONS} WHERE n.nspname = ? AND c.relkind IN ('r', 'v', 'm', 'p', 'f') AND NOT c.relispartition ORDER BY c.relname`, [db], { maxRows: 50000 });
      return r.rows.map(([name, type, rows, size, comment]) => ({
        name, view: type.includes('VIEW'), type, engine: '', rows: rows === null ? null : Number(rows), size: Number(size || 0), comment: comment || '' }));
    },
    async columns(q, db, table) {
      const r = await q(PG_COLUMNS + (table ? ' AND c.relname = ?' : '') + ' ORDER BY c.relname, a.attnum', table ? [db, table] : [db], { maxRows: 50000, maxCell: 1024 });
      return r.rows.map(([table, name, type, dataType, nullable, def, key, extra, comment, enumList, collation]) => ({
        table, name, type, dataType, nullable: nullable === 'YES', default: def, key, extra, comment: comment || '', charset: null, collation,
        autoIncrement: extra === 'identity' || extra === 'identity always' || extra === 'serial',
        generated: extra === 'identity always' || extra === 'generated stored',
        enum: enumList ? parseEnum(`enum(${enumList})`) : null, expressionDefault: def !== null,
      }));
    },
    async routines(q, db) {
      const r = await q(`SELECT p.proname, CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, pg_get_function_identity_arguments(p.oid), p.oid::text
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ? AND p.prokind IN ('f', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        ORDER BY 1, 3`, [db], { maxRows: 10000 });
      const counts = new Map();
      for (const [name] of r.rows) counts.set(name, (counts.get(name) || 0) + 1);
      return r.rows.map(([name, type, args, oid]) => ({ name, type, args, oid, label: counts.get(name) > 1 ? `${name}(${args})` : name }));
    },
    async routineSource(q, db, routine) {
      const r = await q('SELECT pg_get_functiondef(?::oid)', [routine.oid], { maxCell: 1 << 20 });
      return SQL.plain(r.rows[0][0]).trimEnd() + ';\n';
    },
    dropRoutine: (db, r) => `DROP ${r.type} ${qualified(db, r.name)}(${r.args})`,
    async createStatement(q, db, item) { return (await postgres.structure(q, db, item.name, item.view)).ddl; },
    rename: (db, item, name) => `ALTER ${item.type === 'MATERIALIZED VIEW' ? 'MATERIALIZED VIEW' : item.view ? 'VIEW' : 'TABLE'} ${qualified(db, item.name)} RENAME TO ${ident(name)}`,
    duplicateStructure: (db, item, name) => `CREATE TABLE ${qualified(db, name)} (LIKE ${qualified(db, item.name)} INCLUDING ALL)`,
    truncate: (db, item) => `TRUNCATE TABLE ${qualified(db, item.name)}`,
    explain: sql => /^\s*explain\b/i.test(sql) ? sql : 'EXPLAIN ' + sql,

    async references(q, db, table, column, outgoing) {
      const from = `FROM pg_catalog.pg_constraint k
        JOIN pg_catalog.pg_class c ON c.oid = k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_class rc ON rc.oid = k.confrelid JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
        JOIN pg_catalog.pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = k.confkey[1]`;
      const r = await q(outgoing
        ? `SELECT rn.nspname, rc.relname, ra.attname ${from} WHERE k.contype = 'f' AND n.nspname = ? AND c.relname = ? AND a.attname = ?`
        : `SELECT n.nspname, c.relname, a.attname ${from} WHERE k.contype = 'f' AND rn.nspname = ? AND rc.relname = ? AND ra.attname = ?`, [db, table, column]);
      return r.rows;
    },

    async structure(q, db, name, view) {
      const t = qualified(db, name);
      const where = 'WHERE n.nspname = ? AND c.relname = ?';
      const stats = (await q(`SELECT CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, pg_total_relation_size(c.oid), pg_relation_size(c.oid),
        pg_indexes_size(c.oid), obj_description(c.oid, 'pg_class'), pg_get_userbyid(c.relowner), c.relkind, CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) END
        ${PG_RELATIONS} ${where}`, [db, name], { maxCell: 1 << 20 })).rows[0] || [];
      const indexes = view ? { rows: [] } : await q(`SELECT i.relname, ix.indisunique, ix.indisprimary, am.amname, pg_get_indexdef(ix.indexrelid, k.n, true), con.conname, pg_get_indexdef(ix.indexrelid)
        FROM pg_catalog.pg_index ix JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid JOIN pg_catalog.pg_class c ON c.oid = ix.indrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_am am ON am.oid = i.relam
        CROSS JOIN LATERAL generate_series(1, ix.indnkeyatts) AS k(n)
        LEFT JOIN pg_catalog.pg_constraint con ON con.conindid = ix.indexrelid AND con.conrelid = c.oid AND con.contype IN ('p', 'u')
        ${where} ORDER BY ix.indisprimary DESC, i.relname, k.n`, [db, name], { maxCell: 1 << 16 });
      const fks = view ? { rows: [] } : await q(`SELECT k.conname, a.attname, rn.nspname, rc.relname, ra.attname, k.confupdtype, k.confdeltype
        FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_class rc ON rc.oid = k.confrelid JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
        CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY AS u(col, rcol, i)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.col
        JOIN pg_catalog.pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = u.rcol
        WHERE k.contype = 'f' AND n.nspname = ? AND c.relname = ? ORDER BY k.conname, u.i`, [db, name]);
      const constraints = view ? { rows: [] } : await q(`SELECT k.conname, pg_get_constraintdef(k.oid, true) FROM pg_catalog.pg_constraint k
        JOIN pg_catalog.pg_class c ON c.oid = k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        ${where} ORDER BY k.contype = 'p' DESC, k.contype = 'u' DESC, k.conname`, [db, name], { maxCell: 1 << 16 });

      const indexMap = new Map();
      const standalone = [];
      for (const [iname, unique, primary, type, col, constraint, def] of indexes.rows) {
        if (!indexMap.has(iname)) {
          indexMap.set(iname, { name: iname, unique: unique === 't', primary: primary === 't', type, comment: '', columns: [],
            drop: constraint ? `ALTER TABLE ${t} DROP CONSTRAINT ${ident(constraint)}` : `DROP INDEX ${qualified(db, iname)}` });
          if (!constraint) standalone.push(SQL.plain(def) + ';');
        }
        indexMap.get(iname).columns.push(col);
      }
      const kind = stats[6];
      let ddl;
      if (view) {
        ddl = `CREATE ${kind === 'm' ? 'MATERIALIZED VIEW' : 'OR REPLACE VIEW'} ${t} AS\n${SQL.plain(stats[7] || '').trim()}`;
      } else {
        const cols = await postgres.columns(q, db, name);
        const lines = cols.map(c => `  ${ident(c.name)} ${c.type}${c.extra === 'identity' ? ' GENERATED BY DEFAULT AS IDENTITY' : c.extra === 'identity always' ? ' GENERATED ALWAYS AS IDENTITY' : ''}`
          + (c.extra === 'generated stored' ? ` GENERATED ALWAYS AS (${c.default}) STORED` : c.default !== null ? ' DEFAULT ' + c.default : '')
          + (c.nullable ? '' : ' NOT NULL'));
        for (const [cname, def] of constraints.rows) lines.push(`  CONSTRAINT ${ident(cname)} ${def}`);
        ddl = `CREATE TABLE ${t} (\n${lines.join(',\n')}\n)`;
        if (standalone.length) ddl += ';\n\n' + standalone.join('\n').replace(/;$/, '');
        for (const c of cols.filter(c => c.comment)) ddl += `;\nCOMMENT ON COLUMN ${t}.${ident(c.name)} IS ${lit(c.comment)}`;
      }
      if (stats[4]) ddl += `;\nCOMMENT ON ${view ? (kind === 'm' ? 'MATERIALIZED VIEW' : 'VIEW') : 'TABLE'} ${t} IS ${lit(stats[4])}`;
      return {
        comment: stats[4],
        info: view ? [['Type', kind === 'm' ? 'Materialized view' : 'View'], ['Owner', stats[5]]] : [
          ['Rows (estimate)', stats[0] === null || stats[0] === undefined ? '—' : Number(stats[0]).toLocaleString()],
          ['Total size', { bytes: stats[1] }], ['Table', { bytes: stats[2] }], ['Indexes', { bytes: stats[3] }], ['Owner', stats[5]],
          ['Partitioned', kind === 'p' ? 'Yes' : 'No']],
        indexes: [...indexMap.values()],
        foreignKeys: groupForeignKeys(fks.rows, fk => `ALTER TABLE ${t} DROP CONSTRAINT ${ident(fk)}`),
        ddl: ddl + ';',
      };
    },

    dropColumn: (db, table, column) => `ALTER TABLE ${qualified(db, table)} DROP COLUMN ${ident(column)}`,
    columnSQL(db, table, existing, spec) {
      const t = qualified(db, table);
      const defaultSQL = () => spec.defaultMode === 'null' ? 'NULL' : spec.defaultMode === 'value' ? lit(spec.defaultValue) : spec.defaultValue.trim();
      const comment = c => `COMMENT ON COLUMN ${t}.${ident(spec.name)} IS ${c ? lit(c) : 'NULL'}`;
      if (!existing) {
        const parts = [ident(spec.name), spec.type];
        if (spec.auto) parts.push('GENERATED BY DEFAULT AS IDENTITY');
        if (!spec.nullable) parts.push('NOT NULL');
        if (spec.defaultMode !== 'none' && !(spec.defaultMode === 'expr' && !spec.defaultValue.trim())) parts.push('DEFAULT ' + defaultSQL());
        return [`ALTER TABLE ${t} ADD COLUMN ${parts.join(' ')}`, spec.comment && comment(spec.comment)].filter(Boolean).join(';\n');
      }
      const out = [];
      const col = ident(spec.name);
      if (spec.name !== existing.name) out.push(`ALTER TABLE ${t} RENAME COLUMN ${ident(existing.name)} TO ${col}`);
      if (spec.type !== existing.type) out.push(`ALTER TABLE ${t} ALTER COLUMN ${col} TYPE ${spec.type} USING ${col}::${spec.type}`);
      if (spec.nullable !== existing.nullable) out.push(`ALTER TABLE ${t} ALTER COLUMN ${col} ${spec.nullable ? 'DROP' : 'SET'} NOT NULL`);
      const identity = existing.extra === 'identity' || existing.extra === 'identity always';
      if (spec.auto && !existing.autoIncrement) out.push(`ALTER TABLE ${t} ALTER COLUMN ${col} ADD GENERATED BY DEFAULT AS IDENTITY`);
      if (!spec.auto && identity) out.push(`ALTER TABLE ${t} ALTER COLUMN ${col} DROP IDENTITY`);
      const before = existing.default === null ? 'none' : existing.default;
      // DEFAULT NULL is the same as no default.
      const after = spec.defaultMode === 'none' || spec.defaultMode === 'null' || (spec.defaultMode === 'expr' && !spec.defaultValue.trim()) ? 'none' : defaultSQL();
      if (after !== before && !(identity && spec.auto)) out.push(`ALTER TABLE ${t} ALTER COLUMN ${col} ${after === 'none' ? 'DROP DEFAULT' : 'SET DEFAULT ' + after}`);
      if ((spec.comment || '') !== (existing.comment || '')) out.push(comment(spec.comment));
      return out.join(';\n') || null;
    },
    indexSQL(db, table, kind, name, columns) {
      const list = columns.map(ident).join(', ');
      return kind === 'PRIMARY KEY' ? `ALTER TABLE ${qualified(db, table)} ADD PRIMARY KEY (${list})`
        : `CREATE ${kind === 'UNIQUE INDEX' ? 'UNIQUE INDEX' : 'INDEX'} ${ident(name)} ON ${qualified(db, table)} (${list})`;
    },
    foreignKeySQL: (db, table, fk) => `ALTER TABLE ${qualified(db, table)} ADD ${fk.name ? 'CONSTRAINT ' + ident(fk.name) + ' ' : ''}FOREIGN KEY (${ident(fk.column)}) REFERENCES ${qualified(db, fk.rtable)} (${ident(fk.rcolumn)}) ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`,
  };

  // ============================================================ SQLite

  const SQLITE_OBJECTS = `FROM sqlite_master m WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;

  const sqlite = {
    kind: 'sqlite',
    schemaWord: 'database',
    defaultPort: 0,
    limitOne: false,
    columnPosition: false, columnComment: false, columnEdit: 'rename', autoLabel: '',
    indexKinds: ['INDEX', 'UNIQUE INDEX'],
    foreignKeys: false, duplicate: false, renameViews: false,
    columnTypes: ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB', 'BOOLEAN', 'DATETIME', 'DATE', 'VARCHAR(255)'],
    newTable: `CREATE TABLE "new_table" (
  "id" INTEGER PRIMARY KEY,
  "name" TEXT NOT NULL,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`,
    server: version => 'SQLite ' + version,

    async databases() { return { schemas: ['main'], others: [] }; },
    async current() { return 'main'; },
    async use() { return 'main'; },
    changesDatabase: () => false,

    async tables(q) {
      const r = await q(`SELECT m.name, CASE m.type WHEN 'view' THEN 'VIEW' ELSE 'BASE TABLE' END ${SQLITE_OBJECTS} ORDER BY m.name`, [], { maxRows: 50000 });
      return r.rows.map(([name, type]) => ({ name, view: type === 'VIEW', type, engine: '', rows: null, size: 0, comment: '' }));
    },
    async columns(q, db, table) {
      const r = await q(`SELECT m.name, p.name, p.type, CASE WHEN p."notnull" THEN 'NO' ELSE 'YES' END, p.dflt_value,
          CASE WHEN p.pk > 0 THEN 'PRI' WHEN EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f WHERE f."from" = p.name) THEN 'MUL' ELSE '' END,
          p.hidden, (SELECT count(*) FROM pragma_table_info(m.name) x WHERE x.pk > 0)
        FROM sqlite_master m JOIN pragma_table_xinfo(m.name) p
        WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND p.hidden <> 1${table ? ' AND m.name = ?' : ''}
        ORDER BY m.name, p.cid`, table ? [table] : [], { maxRows: 50000, maxCell: 1024 });
      return r.rows.map(([table, name, type, nullable, def, key, hidden, pkCount]) => ({
        // An INTEGER PRIMARY KEY is the rowid, which is never NULL whatever table_info says.
        table, name, type, dataType: type, nullable: nullable === 'YES' && !(key === 'PRI' && pkCount === '1' && /^INTEGER$/i.test(type)), default: def, key, charset: null, collation: null, comment: '',
        extra: hidden === '2' ? 'generated' : hidden === '3' ? 'generated stored' : key === 'PRI' && pkCount === '1' && /^INTEGER$/i.test(type) ? 'rowid' : '',
        autoIncrement: key === 'PRI' && pkCount === '1' && /^INTEGER$/i.test(type), generated: hidden === '2' || hidden === '3',
        enum: null, expressionDefault: def !== null,
      }));
    },
    async routines() { return []; },
    async createStatement(q, db, item) { return (await sqlite.structure(q, db, item.name, item.view)).ddl; },
    rename: (db, item, name) => item.view ? null : `ALTER TABLE ${qualified(db, item.name)} RENAME TO ${ident(name)}`,
    duplicateStructure: () => null,
    truncate: (db, item) => `DELETE FROM ${qualified(db, item.name)}`,
    explain: sql => /^\s*explain\b/i.test(sql) ? sql : 'EXPLAIN QUERY PLAN ' + sql,

    async references(q, db, table, column, outgoing) {
      const r = await q(outgoing
        ? `SELECT 'main', f."table", coalesce(f."to", (SELECT p.name FROM pragma_table_info(f."table") p WHERE p.pk = 1)) FROM pragma_foreign_key_list(?) f WHERE f."from" = ?`
        : `SELECT 'main', m.name, f."from" FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
           WHERE m.type = 'table' AND f."table" = ? AND coalesce(f."to", (SELECT p.name FROM pragma_table_info(f."table") p WHERE p.pk = 1)) = ?`,
        [table, column]);
      return r.rows;
    },

    async structure(q, db, name, view) {
      const ddl = await q(`SELECT sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type = 'table' DESC, type = 'view' DESC, name`, [name], { maxCell: 1 << 20 });
      const ddlText = ddl.rows.map(r => SQL.plain(r[0]).trim()).join(';\n\n') + ';';
      if (view) return { comment: '', info: [['Type', 'View']], indexes: [], foreignKeys: [], ddl: ddlText };
      const indexes = await q(`SELECT il.name, il."unique", il.origin, ii.name FROM pragma_index_list(?) il JOIN pragma_index_info(il.name) ii
        ORDER BY il.origin = 'pk' DESC, il.name, ii.seqno`, [name]);
      const fks = await q(`SELECT 'fk' || f.id, f."from", 'main', f."table", coalesce(f."to", ''), f.on_update, f.on_delete FROM pragma_foreign_key_list(?) f ORDER BY f.id, f.seq`, [name]);
      const cols = await sqlite.columns(q, db, name);
      const indexMap = new Map();
      for (const [iname, unique, origin, col] of indexes.rows) {
        if (!indexMap.has(iname)) {
          indexMap.set(iname, { name: iname, unique: unique === '1', primary: origin === 'pk', type: origin === 'c' ? 'index' : origin === 'pk' ? 'primary key' : 'unique constraint',
            comment: '', columns: [], drop: origin === 'c' ? `DROP INDEX ${qualified('main', iname)}` : null });
        }
        indexMap.get(iname).columns.push(col);
      }
      const pk = cols.filter(c => c.key === 'PRI');
      const list = [...indexMap.values()];
      if (pk.length && !list.some(ix => ix.primary)) list.unshift({ name: 'PRIMARY', unique: true, primary: true, type: 'rowid', comment: '', columns: pk.map(c => c.name), drop: null });
      return {
        comment: '',
        info: [['Type', /\bWITHOUT\s+ROWID\b/i.test(ddlText) ? 'Table (without rowid)' : 'Table'], ['Columns', String(cols.length)], ['Indexes', String(list.length)]],
        indexes: list,
        foreignKeys: groupForeignKeys(fks.rows, null),
        ddl: ddlText,
      };
    },

    dropColumn: (db, table, column) => `ALTER TABLE ${qualified(db, table)} DROP COLUMN ${ident(column)}`,
    columnSQL(db, table, existing, spec) {
      const t = qualified(db, table);
      if (existing) return spec.name === existing.name ? null : `ALTER TABLE ${t} RENAME COLUMN ${ident(existing.name)} TO ${ident(spec.name)}`;
      const parts = [ident(spec.name), spec.type];
      if (!spec.nullable) parts.push('NOT NULL');
      if (spec.defaultMode === 'null') parts.push('DEFAULT NULL');
      if (spec.defaultMode === 'value') parts.push('DEFAULT ' + lit(spec.defaultValue));
      if (spec.defaultMode === 'expr' && spec.defaultValue.trim()) parts.push('DEFAULT ' + (/^\(/.test(spec.defaultValue.trim()) || /^[\w]+$/.test(spec.defaultValue.trim()) ? spec.defaultValue.trim() : `(${spec.defaultValue.trim()})`));
      return `ALTER TABLE ${t} ADD COLUMN ${parts.join(' ')}`;
    },
    indexSQL: (db, table, kind, name, columns) => `CREATE ${kind === 'UNIQUE INDEX' ? 'UNIQUE INDEX' : 'INDEX'} ${qualified(db, name)} ON ${ident(table)} (${columns.map(ident).join(', ')})`,
    foreignKeySQL: () => null,
  };

  const Dialects = { mysql, postgres, sqlite, for: kind => ({ postgres, sqlite })[kind] || mysql };
  if (typeof module !== 'undefined') module.exports = Dialects;
  else root.Dialects = Dialects;
})(typeof window !== 'undefined' ? window : globalThis);
