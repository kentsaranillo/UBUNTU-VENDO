'use strict';
const {Pool,types}=require('pg');
const {AsyncLocalStorage}=require('node:async_hooks');
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const {postgresDDL}=require('./postgres-schema');
// Fail rather than silently rounding a balance, ID or byte counter.
for(const oid of [20,1700])types.setTypeParser(oid,value=>{
  const n=Number(value);if(!Number.isFinite(n)||Math.abs(n)>Number.MAX_SAFE_INTEGER)throw new Error('PostgreSQL numeric precision exceeded');return n;
});
function placeholders(sql){
  let quoted=false,n=0,out='';
  for(let i=0;i<sql.length;i++){
    const c=sql[i];
    if(c==="'"){if(quoted&&sql[i+1]==="'"){out+="''";i++;continue;}quoted=!quoted;}
    out+=c==='?'&&!quoted?'$'+(++n):c;
  }return out;
}
function translate(sql){
  sql=String(sql).trim();
  if(/^CREATE\s/i.test(sql)||/^ALTER TABLE/i.test(sql))return postgresDDL(sql);
  const ignore=/^INSERT OR IGNORE\b/i.test(sql);
  sql=sql.replace(/^INSERT OR IGNORE\b/i,'INSERT');
  if(ignore&&!/\bON CONFLICT\b/i.test(sql))sql+=' ON CONFLICT DO NOTHING';
  sql=sql.replace(/\s+COLLATE NOCASE\b/gi,' COLLATE "C"');
  sql=sql.replace(/\bdatetime\(/gi,'vendo_datetime(').replace(/\bdate\(/gi,'vendo_date(');
  return placeholders(sql);
}
class PostgresDatabase {
  constructor(){
    if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required; PostgreSQL is the only runtime database');
    this.schema=process.env.PG_SCHEMA||'public';
    if(!/^[a-z][a-z0-9_]{0,62}$/.test(this.schema)||this.schema.startsWith('pg_'))throw new Error('Invalid PG_SCHEMA');
    this.scope=new AsyncLocalStorage();
    this.pool=new Pool({connectionString:process.env.DATABASE_URL,application_name:require('node:path').basename(process.argv[1]||'vendoos'),max:Number(process.env.PG_POOL_MAX||10),connectionTimeoutMillis:5000,idleTimeoutMillis:30000,statement_timeout:15000,lock_timeout:5000,
      options:`-c timezone=UTC -c search_path=${this.schema},pg_catalog`});
    this.pool.on('error',()=>console.error('PostgreSQL idle connection failed'));
  }
  async context(work){
    if(this.scope.getStore()?.client)return work();
    const state={client:null};
    return this.scope.run(state,async()=>{try{return await work();}finally{if(state.client){let failure;try{await state.client.query('ROLLBACK');}catch(error){failure=error;throw error;}finally{state.client.release(failure);state.client=null;}}}});
  }
  async query(sql,params=[]){return (this.scope.getStore()?.client||this.pool).query(sql,params);}
  async initialize(){
    const bootstrap=await this.pool.connect();
    await bootstrap.query('SELECT pg_advisory_lock(76192021)');
    try {
    if(this.schema!=='public')await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    await bootstrap.query(`CREATE OR REPLACE FUNCTION vendo_datetime(VARIADIC args text[]) RETURNS text LANGUAGE plpgsql STABLE AS $$
    DECLARE d timestamp; m text; BEGIN
      d := CASE WHEN args[1]='now' THEN CURRENT_TIMESTAMP AT TIME ZONE 'UTC' ELSE args[1]::timestamptz AT TIME ZONE 'UTC' END;
      FOREACH m IN ARRAY args[2:array_length(args,1)] LOOP
        IF m='start of day' THEN d:=date_trunc('day',d);
        ELSIF m='start of month' THEN d:=date_trunc('month',d);
        ELSE d:=d+m::interval; END IF;
      END LOOP;
      RETURN to_char(d,'YYYY-MM-DD HH24:MI:SS'); END $$;
      CREATE OR REPLACE FUNCTION vendo_date(input text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT to_char(input::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD') $$;`);
    }finally{try{await bootstrap.query('SELECT pg_advisory_unlock(76192021)');}finally{bootstrap.release();}}
  }
  async all(sql,params=[]){return (await this.query(sql,params)).rows;}
  async get(sql,params=[]){return (await this.query(sql,params)).rows[0];}
  async transaction(work){
    if(this.scope.getStore()?.client)return work();
    return this.context(async()=>{await this.exec('BEGIN');try{const result=await work();await this.exec('COMMIT');return result;}catch(e){await this.exec('ROLLBACK');throw e;}});
  }
  prepare(source){
    const sql=translate(source);
    const execute=async(args,write=false)=>{
      let text=sql;
      if(write&&/^INSERT\b/i.test(text)&&!(/\bRETURNING\b/i.test(text)))text+=' RETURNING *';
      try {const r=await this.query(text,args);return {rows:r.rows,changes:r.rowCount,lastInsertRowid:r.rows[0]?.id??null};}
      catch(e){if(e.code==='23505')e.message='UNIQUE constraint violation';throw e;}
    };
    return {all:async(...args)=>(await execute(args)).rows,get:async(...args)=>(await execute(args)).rows[0],run:async(...args)=>execute(args,true)};
  }
  async exec(sql){
    const text=String(sql).trim();
    if(/^BEGIN(?: IMMEDIATE)?$/i.test(text)){
      const state=this.scope.getStore();if(!state)throw new Error('Transaction requires database context');
      if(state.client)throw new Error('Nested BEGIN is not allowed');
      const client=await this.pool.connect();state.client=client;
      try{await client.query('BEGIN');}catch(e){state.client=null;client.release();throw e;}return;
    }
    if(/^(COMMIT|ROLLBACK)$/i.test(text)){
      const state=this.scope.getStore();if(!state?.client)return;
      const client=state.client;let failure;try{await client.query(text);}catch(error){failure=error;throw error;}finally{client.release(failure);state.client=null;}return;
    }
    return this.query(translate(text));
  }
  async backup(file){
    if(this.scope.getStore()?.client)throw new Error('Cannot back up inside a transaction');
    const handle=await fs.promises.open(file,'wx',0o600);await handle.close();
    try{await this.command('/usr/bin/pg_dump',['--format=custom','--no-owner','--file',file]);}
    catch(e){await fs.promises.unlink(file).catch(()=>{});throw e;}
    return file;
  }
  command(bin,args){
    return new Promise((resolve,reject)=>{
      const env={...process.env};
      // Expand the URL into libpq environment fields; credentials stay out
      // of process arguments and logs.
      const uri=new URL(process.env.DATABASE_URL);
      env.PGDATABASE=decodeURIComponent(uri.pathname.slice(1));
      env.PGHOST=uri.searchParams.get('host')||uri.hostname||'/var/run/postgresql';
      env.PGPORT=uri.port||uri.searchParams.get('port')||'5432';
      if(uri.username)env.PGUSER=decodeURIComponent(uri.username);
      if(uri.password)env.PGPASSWORD=decodeURIComponent(uri.password);
      if(uri.searchParams.has('sslmode'))env.PGSSLMODE=uri.searchParams.get('sslmode');
      const child=spawn(bin,args,{env,stdio:['ignore','ignore','ignore']});
      child.on('error',()=>reject(new Error('PostgreSQL maintenance command failed')));
      child.on('exit',code=>code===0?resolve():reject(new Error('PostgreSQL maintenance command failed')));
    });
  }
  async close(){await this.pool.end();}
}
module.exports={PostgresDatabase,translate};
