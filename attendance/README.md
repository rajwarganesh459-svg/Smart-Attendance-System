# Class Attendance System
Run: `node server.js` (Node 18+, no installs), open http://localhost:3000. Data is stored in data.json.

Automatic mode: in a group page, open "Automatic sending", set time, days and classroom, Save. The server then sends codes by itself (it must stay running; set TZ env var for your timezone, e.g. TZ=Asia/Kolkata node server.js).

Flow: teacher registers and creates a group -> students register and join with the join code ->
students keep the page open (it reports their location/network) -> teacher clicks "Send code to students in class" ->
only students who pass the in-class check get their own personal code -> they enter it to mark present ->
the teacher's day sheet updates live and lists every student as present or absent (teacher can override).

Notes: browsers allow location only on HTTPS or localhost, so for real classrooms deploy behind HTTPS
(or use Wi-Fi mode, which needs no location). GPS indoors can be off by 20-50 m, so use a radius of 50-100 m.
