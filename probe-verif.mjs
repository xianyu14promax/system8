import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('D:/Users/xianyu/Desktop/系统8/cwx-sandbox-b/data/capcloud.db');
console.log(db.prepare("select sql from sqlite_master where name='capability_versions'").get().sql);
console.log(JSON.stringify(db.prepare("select * from capability_versions").all()));
console.log(db.prepare("select sql from sqlite_master where name='capabilities'").get().sql);
