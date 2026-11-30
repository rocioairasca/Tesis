import React, { useState } from "react";
import { Alert, Form, Input, Button, message, Typography } from "antd";
import { UserOutlined, LockOutlined, MailOutlined, SyncOutlined, CheckOutlined } from '../components/AppIcons';
import { registerUser, getInvitation } from "../services/authService";
import { getUserFriendlyError } from "../utils/userFriendlyErrors";
import { CRITERIA, checkCriteria, getStrength, generatePassword } from "../utils/passwordStrength.mjs";

const { Text } = Typography;

// Strength level → bar colour (uses GrowSync tokens)
const STRENGTH_COLOR = {
  none:   'transparent',
  weak:   '#C43838',
  medium: '#A66A08',
  strong: '#287849',
};

function StrengthBar({ password }) {
  const strength = getStrength(password);
  const criteria = checkCriteria(password);
  const color    = STRENGTH_COLOR[strength.level];
  const pct      = strength.score / CRITERIA.length * 100;

  if (!password) return null;

  return (
    <div style={{ marginTop: -8, marginBottom: 12 }}>
      {/* Bar + label */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <div style={{
          flex: 1, height: 4, borderRadius: 2,
          background: '#DCE1E7', overflow: 'hidden',
        }}>
          <div style={{
            height: '100%', borderRadius: 2,
            width: `${pct}%`, background: color,
            transition: 'width 0.25s ease, background-color 0.25s ease',
          }} />
        </div>
        {strength.label && (
          <span style={{
            fontSize: 11, fontWeight: 500,
            color, minWidth: 44, textAlign: 'right',
            transition: 'color 0.25s ease',
          }}>
            {strength.label}
          </span>
        )}
      </div>

      {/* Criteria checklist */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: '1fr 1fr',
        gap: '3px 12px',
      }}>
        {CRITERIA.map((c, i) => {
          const met = criteria[i];
          return (
            <div key={c.key} style={{
              display: 'flex', alignItems: 'center', gap: 5,
              fontSize: 11,
              color: met ? '#287849' : '#8A929E',
              transition: 'color 0.2s ease',
            }}>
              {met ? (
                <CheckOutlined style={{ fontSize: 10, flexShrink: 0 }} />
              ) : (
                <span style={{
                  width: 10, height: 10, borderRadius: '50%', flexShrink: 0,
                  border: '1.5px solid #DCE1E7', display: 'inline-block',
                }} />
              )}
              <span>{c.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const RegisterForm = ({ onSwitchToLogin, token }) => {
  const [loading,          setLoading]          = useState(false);
  const [invitation,       setInvitation]       = useState(null);
  const [invitationLoading,setInvitationLoading]= useState(false);
  const [invitationError,  setInvitationError]  = useState(null);
  const [showPassword,     setShowPassword]     = useState(false);
  const [showConfirm,      setShowConfirm]      = useState(false);
  const [form] = Form.useForm();

  // Watch password in real-time for the strength indicator
  const passwordValue = Form.useWatch('password', form) ?? '';

  React.useEffect(() => {
    if (!token) return;
    setInvitationLoading(true);
    setInvitationError(null);
    getInvitation(token)
      .then(data => {
        setInvitation(data);
        form.setFieldsValue({ email: data.email });
      })
      .catch(err => {
        setInvitation(null);
        const friendlyMessage = getUserFriendlyError(err, "Invitación inválida o expirada");
        setInvitationError(friendlyMessage);
        message.error(friendlyMessage);
      })
      .finally(() => setInvitationLoading(false));
  }, [token, form]);

  const handleGenerate = () => {
    const pwd = generatePassword();
    form.setFieldsValue({ password: pwd, confirm: pwd });
    // Reveal both fields so the user can inspect and copy
    setShowPassword(true);
    setShowConfirm(true);
  };

  const onFinish = async (values) => {
    try {
      setLoading(true);
      if (token && !invitation) {
        message.error("Primero debe validarse la invitación");
        return;
      }
      const { username, email, password } = values;
      const response = await registerUser({ username, email, password, token });
      message.success(response?.message || "Usuario registrado correctamente");
      setTimeout(() => onSwitchToLogin?.(), 800);
    } catch (error) {
      message.error(getUserFriendlyError(error, "No se pudo registrar el usuario"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Form name="register_form" onFinish={onFinish} layout="vertical" form={form}>
      {token && invitation && (
        <Alert
          type="success"
          showIcon
          style={{ marginBottom: 16 }}
          message="Invitación validada"
          description={
            <Text>
              Vas a crear la cuenta administradora de {invitation.companyName || "la empresa invitada"}.
            </Text>
          }
        />
      )}

      {token && invitationError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message="No se pudo validar la invitación"
          description={invitationError}
        />
      )}

      <Form.Item
        name="username"
        rules={[{ required: true, message: "Por favor ingresá un nombre de usuario" }]}
      >
        <Input prefix={<UserOutlined />} placeholder="Nombre de usuario" />
      </Form.Item>

      <Form.Item
        name="email"
        rules={[
          { required: true, message: "Por favor ingresá tu correo electrónico" },
          { type: "email", message: "Correo no válido" },
        ]}
      >
        <Input prefix={<MailOutlined />} placeholder="Correo electrónico" disabled={!!token} />
      </Form.Item>

      <Form.Item
        name="password"
        rules={[{ required: true, message: "Por favor ingresá una contraseña" }]}
        style={{ marginBottom: 4 }}
      >
        <Input.Password
          prefix={<LockOutlined />}
          placeholder="Contraseña"
          visibilityToggle={{ visible: showPassword, onVisibleChange: setShowPassword }}
        />
      </Form.Item>

      <StrengthBar password={passwordValue} />

      {/* Generate password button */}
      <div style={{ marginBottom: 16, marginTop: -4 }}>
        <Button
          type="text"
          size="small"
          icon={<SyncOutlined />}
          onClick={handleGenerate}
          style={{
            padding: '0 4px', fontSize: 12,
            color: '#437118', height: 'auto',
          }}
        >
          Generar contraseña segura
        </Button>
      </div>

      <Form.Item
        name="confirm"
        dependencies={["password"]}
        hasFeedback
        rules={[
          { required: true, message: "Por favor confirmá tu contraseña" },
          ({ getFieldValue }) => ({
            validator(_, value) {
              if (!value || getFieldValue("password") === value) return Promise.resolve();
              return Promise.reject(new Error("Las contraseñas no coinciden"));
            },
          }),
        ]}
      >
        <Input.Password
          prefix={<LockOutlined />}
          placeholder="Confirmar contraseña"
          visibilityToggle={{ visible: showConfirm, onVisibleChange: setShowConfirm }}
        />
      </Form.Item>

      <Form.Item>
        <Button
          type="primary"
          htmlType="submit"
          block
          loading={loading || invitationLoading}
          disabled={!!token && (!invitation || invitationLoading)}
          style={{ backgroundColor: "#437118", borderColor: "#437118" }}
        >
          Registrarse
        </Button>
      </Form.Item>
    </Form>
  );
};

export default RegisterForm;
