import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('D:/Users/xianyu/Desktop/系统8/cwx-sandbox-b/data/capcloud.db');
const names = db.prepare("select name from sqlite_master where type='table' and name like '%acqui%'").all();
console.log(JSON.stringify(names));
for (const n of names) {
  console.log(n.name, db.prepare(`select sql from sqlite_master where name='${n.name}'`).get().sql);
  console.log('rows', JSON.stringify(db.prepare(`select * from ${n.name} limit 3`).all()));
}
