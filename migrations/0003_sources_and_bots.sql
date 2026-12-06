-- Where people came from, and automated visits counted apart from people.
-- Like everything else, only running totals are public; see SPEC.md.

-- How a visitor arrived: a referring site ("google.com"), a tag from a shared link
-- ("ref:linkedin") or 'direct'. One visitor can arrive several ways over time.
CREATE TABLE source_visitors (
  source  TEXT NOT NULL,
  visitor TEXT NOT NULL,
  PRIMARY KEY (source, visitor)
);
CREATE TABLE source_months (
  source  TEXT NOT NULL,
  month   TEXT NOT NULL,
  visitor TEXT NOT NULL,
  PRIMARY KEY (source, month, visitor)
);

-- Automated visits: self-declared bots, automated browsers, and visits from cloud
-- networks (link previews, scanners). `kind` is 'crawler', 'automated' or the network's
-- name ('Google', 'Amazon', …). They never touch the people tables above.
CREATE TABLE bots (
  visitor    TEXT    PRIMARY KEY,
  kind       TEXT    NOT NULL,
  first_seen INTEGER NOT NULL
);
CREATE TABLE bot_months (
  month   TEXT NOT NULL,
  visitor TEXT NOT NULL,
  ip      TEXT NOT NULL,            -- sha256(salt + IP), for the same per-IP cap as people
  kind    TEXT NOT NULL,
  PRIMARY KEY (month, visitor)
);
CREATE INDEX bot_months_ip ON bot_months (month, ip);
CREATE TABLE bot_pages (
  page    TEXT NOT NULL,
  visitor TEXT NOT NULL,
  PRIMARY KEY (page, visitor)
);

-- New counter kinds: 'source' (key = source), 'bot' (key = kind), 'bot_page' (key = page, all time only).
CREATE TRIGGER source_visitors_new AFTER INSERT ON source_visitors BEGIN
  INSERT INTO counters VALUES ('source', NEW.source, 'all', 1)
    ON CONFLICT DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER source_months_new AFTER INSERT ON source_months BEGIN
  INSERT INTO counters VALUES ('source', NEW.source, NEW.month, 1)
    ON CONFLICT DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER bots_new AFTER INSERT ON bots BEGIN
  INSERT INTO counters VALUES ('bot', NEW.kind, 'all', 1)
    ON CONFLICT DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER bot_months_new AFTER INSERT ON bot_months BEGIN
  INSERT INTO counters VALUES ('bot', NEW.kind, NEW.month, 1)
    ON CONFLICT DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER bot_pages_new AFTER INSERT ON bot_pages BEGIN
  INSERT INTO counters VALUES ('bot_page', NEW.page, 'all', 1)
    ON CONFLICT DO UPDATE SET n = n + 1;
END;
