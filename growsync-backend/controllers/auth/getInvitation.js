const supabase = require('../../db/supabaseClient');

/**
 * GET /api/invitations/:token
 * Obtiene información básica de una invitación (solo email)
 * Endpoint público para autocompletar el formulario de registro
 */
module.exports = async function getInvitation(req, res) {
    res.set('Cache-Control', 'no-store');
    const { token } = req.params;

    if (!token) {
        return res.status(400).json({ error: 'BadRequest', message: 'Token requerido' });
    }

    try {
        const { data: invite, error } = await supabase
            .from('invitations')
            .select('email, role, company_id, expires_at, companies(name)')
            .eq('token', token)
            .eq('used', false)
            .is('cancelled_at', null)
            .gt('expires_at', new Date().toISOString())
            .single();

        if (error || !invite || ![0, 1, 2].includes(invite.role) || !invite.company_id) {
            return res.status(404).json({ error: 'NotFound', message: 'Invitación no encontrada o expirada' });
        }

        return res.status(200).json({
            email: invite.email,
            role: invite.role,
            companyName: invite.companies?.name || null,
            expiresAt: invite.expires_at
        });

    } catch (err) {
        console.error('Get invitation error:', { code: err.code });
        return res.status(500).json({ error: 'ServerError', message: 'Error al obtener la invitación' });
    }
};
