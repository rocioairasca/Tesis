const supabase = require('../../db/supabaseClient');

module.exports = async function cancelInvitation(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const { company_id, id: actor_id } = req.user;
  const { id } = req.params;

  try {
    const { data: inv, error: fetchErr } = await supabase
      .from('invitations')
      .select('id, used, expires_at, cancelled_at, company_id')
      .eq('id', id)
      .eq('company_id', company_id)
      .maybeSingle();

    if (fetchErr || !inv) {
      return res.status(404).json({ error: 'NotFound', message: 'Invitación no encontrada' });
    }

    if (inv.used) {
      return res.status(409).json({
        error: 'AlreadyUsed',
        message: 'No se puede cancelar una invitación ya utilizada.',
      });
    }
    if (inv.cancelled_at) {
      return res.status(409).json({
        error: 'AlreadyCancelled',
        message: 'Esta invitación ya fue cancelada.',
      });
    }
    if (new Date(inv.expires_at) <= new Date()) {
      return res.status(409).json({
        error: 'Expired',
        message: 'No se puede cancelar una invitación vencida.',
      });
    }

    const { data: updated, error: updateErr } = await supabase
      .from('invitations')
      .update({
        cancelled_at: new Date().toISOString(),
        cancelled_by: actor_id,
      })
      .eq('id', id)
      .eq('company_id', company_id)
      .select('id, email, role, created_at, expires_at, used, cancelled_at')
      .single();

    if (updateErr) throw updateErr;

    return res.json({ message: 'Invitación cancelada', invitation: updated });
  } catch (err) {
    next(err);
  }
};
