-- Nuevo concepto (2026-12-10): ya no hay un tema por ciudad. Son 5 temas con una pregunta cada uno.
-- Borra las respuestas y envíos de prueba, porque los temas y preguntas cambiaron.
-- correcta = posición de la opción correcta, empezando en 0.
DELETE FROM respuestas;
DELETE FROM envios_tema;
UPDATE colaboradores SET enviado_en = NULL;
DELETE FROM preguntas;
DELETE FROM temas;
INSERT INTO temas (id, orden, nombre, ciudad) VALUES
 (1, 1, 'Epidemiología', NULL),
 (2, 2, 'Humanización', NULL),
 (3, 3, 'Calidad', NULL),
 (4, 4, 'Farmacia - Biomédica - Laboratorio', NULL),
 (5, 5, 'Talento Humano - SST - Gestión Ambiental', NULL);
INSERT INTO preguntas (tema_id, orden, enunciado, opciones, correcta) VALUES
 (1, 1, 'En Colombia, los eventos de interés en salud pública se notifican al:', '["PILA", "RIPS", "SIVIGILA", "RUAF"]', 2),
 (2, 1, 'Humanizar la atención en salud significa:', '["Dar prioridad a los trámites sobre las personas", "Atender lo más rápido posible sin hablar con el paciente", "Tratar a cada paciente con respeto, empatía y dignidad, como persona y no como un caso", "Que solo el médico se encargue del trato al paciente"]', 2),
 (3, 1, '¿De qué manera contribuyen los paquetes instruccionales a prevenir eventos adversos durante la atención en salud?', '["Actuando solamente después de que se presenta un incidente", "Brindando herramientas para identificar, prevenir y reducir los riesgos asociados a la atención", "Concentrando la prevención de riesgos únicamente en el personal administrativo", "Promoviendo que cada profesional realice los procedimientos según su propio criterio"]', 1),
 (4, 1, 'Un paciente que recibe tramadol presenta estreñimiento leve, una reacción ya conocida de los opioides. ¿Qué se debe hacer?', '["No reportarlo, porque es una reacción esperada y ya descrita", "Reportarlo solo si se convierte en una reacción grave", "Reportarlo como sospecha de reacción adversa", "Esperar a confirmar que el tramadol fue la causa antes de reportar"]', 2),
 (5, 1, 'Si sufres un accidente de trabajo, debes:', '["No reportarlo si la lesión es leve", "Esperar al final del turno para ver si mejora", "Informarlo de inmediato a tu jefe y al área de Seguridad y Salud en el Trabajo", "Contarlo solo a un compañero"]', 2);
