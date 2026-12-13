'use strict';
// Module-only native fixtures use the application's identity columns before ISP FKs initialize.
async function initialize(db){await db.query(`CREATE TABLE admin_users(id bigint PRIMARY KEY,username text NOT NULL UNIQUE,role text NOT NULL DEFAULT 'admin',enabled integer NOT NULL DEFAULT 1)`);}
module.exports={initialize};
