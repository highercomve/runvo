-- The knowledge database, part of app.db. Texts never change: an edit adds a version.
create table knowledge_items(id text primary key, project_id text, kind text not null check(kind in('lesson','finding','decision','how-to','pitfall','idea')),
  state text not null check(state in('suggested','in_use','still_true','rejected','retired')), topic text not null default '', version integer not null, from_internet integer not null default 0, confirmed_at integer, created_at integer not null);
create table knowledge_versions(item_id text not null references knowledge_items(id), version integer not null, title text not null, applies_when text not null, body text not null, actor text not null, run_id text, step_id text, reason text, created_at integer not null, primary key(item_id, version));
create table knowledge_sources(item_id text not null, version integer not null, kind text not null check(kind in('link','run','commit','issue','file','person')), ref text not null, at_commit text, quote text, seen_at integer not null, foreign key(item_id, version) references knowledge_versions(item_id, version));
create table knowledge_links(from_id text not null references knowledge_items(id), to_id text not null references knowledge_items(id), relation text not null check(relation in('supports','contradicts','replaces','part_of','led_to')), primary key(from_id, to_id, relation));
create table knowledge_decisions(item_id text not null, version integer not null, decision text not null check(decision in('approve','reject','still_true','retire','edit')), actor text not null, reason text, at integer not null);
create table knowledge_uses(item_id text not null, version integer not null, run_id text not null, step_id text not null, how text not null check(how in('given','searched')), verdict text check(verdict in('helped','not_needed','wrong')), at integer not null);
create table idea_runs(item_id text not null references knowledge_items(id), run_id text not null, change_ref text, before_json text, after_json text);
create index knowledge_by_project on knowledge_items(project_id, state, topic);
create index sources_by_ref on knowledge_sources(kind, ref);          -- "was this link suggested or rejected before?"
create virtual table knowledge_text using fts5(item_id unindexed, title, body, topic, tokenize='porter unicode61 remove_diacritics 2');
create trigger knowledge_no_update before update on knowledge_versions begin select raise(abort, 'versions never change'); end;
