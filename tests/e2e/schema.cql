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

CREATE TABLE e2e.load (host text, ts timestamp, cpu double, mem double, PRIMARY KEY (host, ts));
INSERT INTO e2e.load (host, ts, cpu, mem) VALUES ('web1', '2026-01-02 10:00:00+0000', 10, 11);
INSERT INTO e2e.load (host, ts, cpu, mem) VALUES ('web1', '2026-01-02 10:01:00+0000', 20, 21);
INSERT INTO e2e.load (host, ts, cpu, mem) VALUES ('web2', '2026-01-02 10:00:00+0000', 30, 31);
INSERT INTO e2e.load (host, ts, cpu, mem) VALUES ('web2', '2026-01-02 10:01:00+0000', 40, 41);

CREATE TABLE e2e.events (service text, ts timestamp, ts_end timestamp, message text, labels set<text>, PRIMARY KEY (service, ts));
INSERT INTO e2e.events (service, ts, ts_end, message, labels)
VALUES ('api', '2026-01-02 10:00:15+0000', '2026-01-02 10:00:30+0000', 'maintenance window', {'planned', 'db'});
INSERT INTO e2e.events (service, ts, message) VALUES ('api', '2026-01-02 10:00:45+0000', 'deployed v2');
INSERT INTO e2e.events (service, ts, message) VALUES ('api', '2026-01-03 10:00:00+0000', 'out of range');
