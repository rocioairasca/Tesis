const supabase = require('../../db/supabaseClient');

module.exports = async function listInvitations(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const { company_id } = req.user;
    const { status } = req.query;

    try {
        let query = supabase
            .from('invitations')
            .select('id, email, role, created_at, expires_at, used, cancelled_at')
            .eq('company_id', company_id)
            .order('created_at', { ascending: false });

        if (status === 'usada') {
            query = query.eq('used', true);
        } else if (status === 'cancelada') {
            query = query.eq('used', false).not('cancelled_at', 'is', null);
        } else if (status === 'pendiente') {
            query = query.eq('used', false).is('cancelled_at', null).gt('expires_at', new Date().toISOString());
        } else if (status === 'vencida') {
            query = query.eq('used', false).is('cancelled_at', null).lte('expires_at', new Date().toISOString());
        }

        const { data, error } = await query;

        if (error) throw error;

        return res.json(data || []);
    } catch (err) {
        next(err);
    }
};
