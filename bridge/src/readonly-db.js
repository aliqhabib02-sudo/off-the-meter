// Imported first by processes that only read (the MCP server): db.js then
// opens the database with writes disabled and does not create or migrate it.
process.env.WA_MCP_DB_QUERY_ONLY = '1';
