// Productos de una planificación con precios: componente REAL + helpers compartidos REALES.
// Datos ficticios. La API es sintética: todo el tráfico externo queda bloqueado y las respuestas
// de sugerencia las libera el test (window.__resolve), para simular respuestas tardías.
import '@ant-design/v5-patch-for-react-19';
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ConfigProvider,Form,Button,Space} from 'antd';
import dayjs from 'dayjs';
import {appTheme} from '../src/theme/theme';
import {cssVariables} from '../src/theme/tokens';
import api from '../src/services/apiClient';
import PlanningFormProducts from '../src/features/planning/components/PlanningFormProducts';
import {formProductFromRow,withPrice} from '../src/features/planning/planningProductPrice.mjs';
import {planningProductPayload} from '../src/utils/inventoryConversion';
import {normalizeUnit} from '../src/utils/inventoryUnits';
import '../src/index.css';
import '../src/App.css';

localStorage.clear();
Object.entries(cssVariables).forEach(([key,value])=>document.documentElement.style.setProperty(key,value));

const catalog=[
  {id:'prod-a',name:'Herbicida Ficticio',unit:'L',available_quantity:500},
  {id:'prod-b',name:'Fertilizante Ficticio',unit:'L',available_quantity:500},
  {id:'prod-c',name:'Fungicida Ficticio',unit:'L',available_quantity:500},
];
// Fila tal como la devuelve la API: numeric de Postgres como string con 6 decimales.
const serverRow={products:[{
  id:'pp-a',planning_product_id:'pp-a',product_id:'prod-a',amount:'10.000000',unit:'L',
  unit_price:'6.000000',price_currency:'USD',price_source:'manual',price_status:'estimated',price_reference_id:null,
}]};

window.__pending=[];   // solicitudes de sugerencia en vuelo
window.__patches=[];   // payloads de guardado
window.__resolve=(index,data)=>window.__pending[index].resolve(data);
api.defaults.adapter=async config=>{
  const match=config.method==='get'&&/^\/products\/([^/]+)\/prices\/suggestion$/.exec(config.url);
  if(!match)throw Error('Tráfico inesperado en el fixture: '+config.method+' '+config.url);
  return new Promise(resolve=>window.__pending.push({
    productId:match[1],date:config.params?.date??null,
    resolve:data=>resolve({data,status:200,statusText:'OK',headers:{},config}),
  }));
};

const withPrices=!location.search.includes('sinPrecios');
// En la app real date_range es un campo registrado (PlanningDateFields); aquí se registra igual.
const RegisteredValue=()=>null;

function Harness(){
  const [form]=Form.useForm();
  const [patch,setPatch]=React.useState(null);
  // Mismo mapeo que Planning.jsx al abrir una planificación.
  const open=()=>{
    form.resetFields();
    form.setFieldsValue({
      date_range:[dayjs('2026-11-10'),dayjs('2026-11-10')],
      products:serverRow.products.map(p=>formProductFromRow(p,normalizeUnit(p.unit))),
    });
  };
  // Mismo armado de payload que Planning.jsx; el "servidor" guarda exactamente lo recibido.
  const save=()=>{
    const payload=(form.getFieldValue('products')||[]).map(p=>withPrice(
      planningProductPayload(p,catalog.find(c=>c.id===p.product_id)||{unit:p.unit}),p));
    window.__patches.push(payload);
    serverRow.products=payload.map(p=>({
      ...p,id:'pp-'+p.product_id,planning_product_id:'pp-'+p.product_id,
      ...(p.unit_price!=null?{unit_price:Number(p.unit_price).toFixed(6)}:{}),
    }));
    setPatch(payload);
  };
  const setDate=day=>form.setFieldValue('date_range',[dayjs('2026-11-'+day),dayjs('2026-11-'+day)]);
  return (
    <ConfigProvider theme={appTheme}>
      <div style={{padding:16,maxWidth:1100}}>
        <Form form={form} layout="vertical">
          <Form.Item name="date_range" noStyle><RegisteredValue/></Form.Item>
          <Space wrap style={{marginBottom:12}}>
            <Button onClick={open}>Abrir planificación</Button>
            <Button onClick={save}>Guardar</Button>
            <Button onClick={open}>Recargar</Button>
            <Button onClick={()=>setDate('10')}>Fecha 10/11</Button>
            <Button onClick={()=>setDate('15')}>Fecha 15/11</Button>
          </Space>
          <PlanningFormProducts form={form} products={catalog} area="10.0000" completed={false} performed={false} canViewPrices={withPrices}/>
        </Form>
        <pre id="patch" hidden>{patch?JSON.stringify(patch):''}</pre>
      </div>
    </ConfigProvider>
  );
}
createRoot(document.getElementById('root')).render(<Harness/>);
