// Terminal business rejections are receipts too: a browser may safely replace
// that intent only if the old key can never later commit a harvest/closure.
async function rejectRequest(client,res,error,context) {
  if(!context || error.code || ![400,404,409,422].includes(error.status))return false;
  const {table,companyId,key,hash}=context;
  if(!['harvest_creation_requests','harvest_closure_requests'].includes(table))throw Error('Invalid receipt table');
  await client.query('ROLLBACK TO SAVEPOINT harvest_work');
  const body={message:error.message,intent_outcome:'rejected'};
  await client.query(`INSERT INTO ${table}(company_id,idempotency_key,request_hash,response_body,response_status)
    VALUES ($1,$2,$3,$4::text::jsonb,$5)`,[companyId,key,hash,JSON.stringify(body),error.status]);
  await client.query('COMMIT');
  res.status(error.status).json(body);
  return true;
}
module.exports={rejectRequest};
