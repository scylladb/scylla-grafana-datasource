CREATE KEYSPACE e2e WITH replication = {'class': 'NetworkTopologyStrategy', 'replication_factor': 1};

CREATE TABLE e2e.types (
    id int PRIMARY KEY,
    big bigint, small smallint, tiny tinyint,
    flag boolean, dbl double, flt float, dec decimal, vint varint,
    txt text, uid uuid, ts timestamp, bin blob, tags list<text>
);
INSERT INTO e2e.types (id, big, small, tiny, flag, dbl, flt, dec, vint, txt, uid, ts, bin, tags)
VALUES (1, 9000000000, 300, 7, true, 1.5, 2.5, 3.25, 42, 'hello scylla',
        11111111-2222-3333-4444-555555555555, '2026-01-02 03:04:05+0000', 0xff, ['a', 'b']);
INSERT INTO e2e.types (id) VALUES (2);

CREATE TABLE e2e.dates (id int PRIMARY KEY, d date);
INSERT INTO e2e.dates (id, d) VALUES (1, '2026-01-02');

CREATE TABLE e2e.counters (id int PRIMARY KEY, c counter);
UPDATE e2e.counters SET c = c + 5 WHERE id = 1;
