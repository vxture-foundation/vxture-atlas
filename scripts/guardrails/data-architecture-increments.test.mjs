import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {resolve,join} from "node:path";
import {spawnSync} from "node:child_process";
test("the actual strict guard reads increment-created tables and columns, then rejects a missing increment",()=>{
 const root=mkdtempSync(join(tmpdir(),"atlas-ddl-increment-"));
 try {
  mkdirSync(join(root,"service/prisma"),{recursive:true});mkdirSync(join(root,"deploy/database/ddl/incr"),{recursive:true});mkdirSync(join(root,"scripts/guardrails"),{recursive:true});
  // Keep the semantic helper beside the real CLI module, as in the repository.
  for(const file of ["check-data-architecture.mjs","data-architecture-semantics.mjs"])writeFileSync(join(root,"scripts/guardrails",file),readFileSync(resolve("scripts/guardrails",file)));
  writeFileSync(join(root,"deploy/database/ddl/00_baseline.sql"),"CREATE SCHEMA fixture;");writeFileSync(join(root,"deploy/database/ddl/98_column_locks.sql"),"");
  const increment=join(root,"deploy/database/ddl/incr/01_test.sql");writeFileSync(increment,"CREATE TABLE IF NOT EXISTS fixture.item(id uuid PRIMARY KEY, label text NOT NULL);");
  writeFileSync(join(root,"service/prisma/schema.prisma"),'model Item {\n id String @id @db.Uuid\n label String\n @@schema("fixture")\n @@map("item")\n}\n');
  const run=()=>spawnSync(process.execPath,["scripts/guardrails/check-data-architecture.mjs","--strict"],{cwd:root,encoding:"utf8"});
  let result=run();assert.equal(result.status,0,result.stdout+result.stderr);
  rmSync(increment);result=run();assert.notEqual(result.status,0);assert.match(result.stdout,/missing from DDL/);
 }finally{rmSync(root,{recursive:true,force:true});}
});
