# -*- coding: utf-8 -*-
"""新竹圖鑑 · 貢丸精
CPU on Linux with Mesa:
LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe blender -b -P /tmp/blender-test/mascot.py
"""
import os
os.environ["LIBGL_ALWAYS_SOFTWARE"] = "1"
os.environ["GALLIUM_DRIVER"] = "llvmpipe"

import bpy
from math import sin, cos, radians, sqrt, atan2, pi, tau
from mathutils import Vector, Euler, Quaternion

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = ('BLENDER_EEVEE_NEXT' if (4, 2, 0) <= bpy.app.version < (5, 0, 0)
                       else 'BLENDER_EEVEE')
if hasattr(scene, "eevee"):
    eevee = scene.eevee
    if hasattr(eevee, "taa_render_samples"):
        eevee.taa_render_samples = 16
    if hasattr(eevee, "use_gtao"):
        eevee.use_gtao = True
        eevee.gtao_distance = 0.24
        eevee.gtao_factor = 1.12
    if hasattr(eevee, "shadow_cube_size"):
        eevee.shadow_cube_size = '1024'

scene.render.resolution_x = scene.render.resolution_y = 1024
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.render.filepath = "/tmp/blender-test/mascot.png"
scene.render.film_transparent = False
scene.view_settings.view_transform = 'Standard'
scene.view_settings.look = 'None'
scene.view_settings.exposure = 0.0

def rgb(code):
    channels = [int(code[i:i+2], 16) / 255 for i in (0, 2, 4)]
    return tuple(v/12.92 if v <= .04045 else ((v+.055)/1.055)**2.4
                 for v in channels) + (1.,)

back = '241d33'
scene.world = bpy.data.worlds.new('深紫褐')
scene.world.use_nodes = True
scene.world.node_tree.nodes.get('Background').inputs[0].default_value = rgb(back)

def finish(name, color, rough=.48, metal=0., glow=0., spec=.32):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = rgb(color)
    shader.inputs['Roughness'].default_value = rough
    shader.inputs['Metallic'].default_value = metal
    shader.inputs['Specular IOR Level'].default_value = spec
    if glow:
        shader.inputs['Emission Color'].default_value = rgb(color)
        shader.inputs['Emission Strength'].default_value = glow
    return mat

def gradient(mat, source, stops, target):
    tree = mat.node_tree
    node = tree.nodes.new('ShaderNodeValToRGB')
    ramp = node.color_ramp
    ramp.elements.remove(ramp.elements[1])
    for i, (pos, color) in enumerate(stops):
        el = ramp.elements.new(pos) if i else ramp.elements[0]
        el.position, el.color = pos, rgb(color)
    tree.links.new(source, node.inputs[0])
    tree.links.new(node.outputs[0], target)

meat = finish('手打貢丸', 'f7e0be', .63, glow=.045)
tree = meat.node_tree
noise = tree.nodes.new('ShaderNodeTexNoise')
noise.inputs['Scale'].default_value = 22
noise.inputs['Detail'].default_value = 2.
noise.inputs['Roughness'].default_value = .58
gradient(meat, noise.outputs['Fac'],
         [(.22,'c88750'),(.315,'eab880'),(.43,'f4d6af'),(.67,'fae6c9'),(.82,'ffefd9')],
         tree.nodes.get('Principled BSDF').inputs['Base Color'])
toast = finish('炙燒', 'cb844c', .75)
caramel = finish('醬香', 'ab5a34', .72)
honey = finish('焦糖色', 'e2a269', .72)
rice = finish('新竹米粉', 'f7f0e3', .45, glow=.085)
rice_gold = finish('湯汁', 'ffe1ac', .52, glow=.07)
chili = finish('辣椒紅', 'ff6f61', .34, glow=.055)
red = finish('朱漆', 'c32e42', .3)
plum = finish('紫檀', '401c32', .35)
ink = finish('眉眼', '32192a', .55, spec=.12)
eye = finish('黑糖瞳孔', '1e1225', .29, spec=.15)
iris = finish('琥珀虹膜', '7e3525', .36, spec=.16)
tree = iris.node_tree
coord = tree.nodes.new('ShaderNodeTexCoord')
xyz = tree.nodes.new('ShaderNodeSeparateXYZ')
tree.links.new(coord.outputs['Generated'], xyz.inputs[0])
gradient(iris, xyz.outputs['Z'], [(.0,'ffbd42'),(.22,'ac4a21'),(.55,'471d2b'),(.9,'291529')],
         tree.nodes.get('Principled BSDF').inputs['Base Color'])
pink = finish('紅暈', 'ff8879', .64, glow=.09)
peach = finish('腮紅高光', 'ffd0ac', .65, glow=.14)
gold = finish('星芒金', 'ffd93c', .29, .27, .32)
amber = finish('琥珀金', 'f59021', .33, .22, .21)
light_gold = finish('蜜金', 'fff091', .27, .12, .38)
white = finish('眼神光', 'fffdf4', .24, glow=1.05)
wood = finish('竹筷', 'efb36e', .43)
ivory = finish('竹尖', 'ffdf9e', .41)

# Reuse the meshes of the unit primitives, especially the little noodle bends.
meshes = {}
painted = {}

def group(name):
    global parts
    parts = bpy.data.collections.new(name)
    scene.collection.children.link(parts)

def primitive(kind):
    if kind not in meshes:
        op = bpy.ops.mesh
        if kind in ('ball','bead'):
            big = kind == 'ball'
            op.primitive_uv_sphere_add(segments=48 if big else 16,
                                       ring_count=32 if big else 10)
        elif kind == 'plane':
            op.primitive_plane_add(size=2)
        elif kind[0] == 'ring':
            op.primitive_torus_add(major_radius=1, minor_radius=kind[1],
                                   major_segments=80, minor_segments=12)
        elif kind[0] == 'cone':
            op.primitive_cone_add(vertices=kind[1], radius1=1, radius2=kind[2], depth=2)
        else:
            op.primitive_cylinder_add(vertices=kind[1], radius=1, depth=2)
        ob = bpy.context.object
        mesh = ob.data
        for p in mesh.polygons:
            p.use_smooth = (kind in ('ball','bead') or kind[0] == 'ring'
                            or (kind[0] in ('cone','tube') and kind[1] >= 12
                                and len(p.vertices) <= 4))
        meshes[kind] = mesh
        bpy.data.objects.remove(ob, do_unlink=True)
    return meshes[kind]

def put(kind, name, loc, scale, mat, rot=(0,0,0)):
    key = (kind, mat.name)
    if key not in painted:
        data = primitive(kind).copy()
        data.materials.append(mat)
        painted[key] = data
    ob = bpy.data.objects.new(name, painted[key])
    parts.objects.link(ob)
    ob.location, ob.scale = loc, scale
    if isinstance(rot, Quaternion):
        ob.rotation_mode = 'QUATERNION'
        ob.rotation_quaternion = rot
    else:
        ob.rotation_euler = rot
    return ob

def oval(name, loc, scale, mat, rot=(0,0,0)):
    return put('ball', name, loc, scale, mat, rot)

def dot(name, loc, r, mat):
    return put('bead', name, loc, (r,r,r), mat)

def rod(name, a, b, r, mat, tip=1., sides=16):
    delta = Vector(b) - Vector(a)
    shape = ('tube', sides) if tip == 1 else ('cone', sides, tip)
    return put(shape, name, (Vector(a)+Vector(b))*.5, (r,r,delta.length*.5),
               mat, delta.to_track_quat('Z','Y'))

def stroke(name, path, size, mat):
    for i, p in enumerate(path):
        dot(name, p, size, mat)
        if i:
            rod(name, path[i-1], p, size, mat, sides=12)

def bezier(a,b,c,d,steps=16):
    a,b,c,d = map(Vector,(a,b,c,d))
    return [a*(1-t)**3 + b*(3*t*(1-t)**2) + c*(3*t*t*(1-t)) + d*t**3
            for t in (i/steps for i in range(steps+1))]

# The camera looks down +Y. Rotate regular prisms so their faces point at it.
def badge(name, center, radius, count=5, angle=0, inner=.49, color=gold):
    center = Vector(center)
    def tile(n, location, sx, sz, depth, phase, mat):
        kind = ('tube', n)
        v = primitive(kind).vertices[0].co
        aligned = Quaternion((0,0,1), pi/2-atan2(v.y,v.x))
        turn = Quaternion((0,1,0),phase) @ Quaternion((1,0,0),pi/2)
        # Blender's regular cylinders have a vertex on the local positive Y axis.
        return put(kind, name, location, (sx,sz,depth), mat, turn @ aligned)
    tile(count, center, radius*inner, radius*inner, radius*.135, angle+pi/count, color)
    base = inner*cos(pi/count)
    height = (1-base)*2/3
    width = inner*sin(pi/count)/sin(tau/3)
    for k in range(count):
        q = angle+tau*k/count
        off = Vector((sin(q),0,cos(q))) * (radius*(1-height))
        tile(3, center+off, radius*width*1.015, radius*height*1.006,
             radius*.13, q, color)
    oval(name+'・反光', center+Vector((-.105,-.144,.145))*radius,
         (radius*.125,radius*.036,radius*.067), light_gold, (0,-.58,0))

def glint(name, at, r, material=gold, angle=.12):
    turn = Quaternion((0,1,0),angle)
    for i in range(4):
        v = turn @ Vector((0,0,r if i%2 == 0 else r*.74))
        rod(name, at, Vector(at)+v, r*.235, material, .014, 12)
        turn = Quaternion((0,1,0),pi/2) @ turn
    dot(name, at, .23*r, material)

group('01 · 貢丸和小短腿')
rx, ry, rz, cz = 1.62, 1.39, 1.57, 2.01
oval('貢丸本體', (0,0,cz), (rx,ry,rz), meat)

def skin(x,z,offset=0):
    return (x, -ry*sqrt(max(0,1-(x/rx)**2-((z-cz)/rz)**2))-offset, z)

def patch(name,x,z,w,h,mat,angle=0,thickness=.016,offset=.007):
    p = skin(x,z,offset)
    normal = Vector((x/rx**2,p[1]/ry**2,(z-cz)/rz**2)).normalized()
    orient = Vector((0,-1,0)).rotation_difference(normal)
    oval(name,p,(w,thickness,h),mat,orient @ Quaternion((0,1,0),angle))

for x,z,w,h,t,m in [
    (-1.17,2.77,.108,.071,-.4,toast),(-1.05,2.87,.048,.034,.1,caramel),
    (-1.27,2.59,.049,.036,-.1,honey),(-.72,3.24,.132,.081,.3,honey),
    (-.57,3.25,.068,.043,.4,toast),(-.49,3.15,.039,.025,0,honey),
    (-.08,3.47,.095,.054,-.22,toast),(.29,3.27,.05,.041,.3,honey),
    (.85,3.14,.088,.056,.15,toast),(.97,3.07,.047,.041,.25,caramel),
    (1.29,2.58,.143,.086,.74,honey),(1.35,2.43,.074,.049,.52,toast),
    (1.41,2.14,.041,.039,.21,caramel),(-1.4,2.26,.059,.041,-.7,toast),
    (-1.24,1.79,.067,.046,-.32,honey),(.44,.79,.065,.043,.7,toast),
    (.57,.83,.042,.034,.15,honey),(-.69,.87,.094,.04,-.22,honey)]:
    patch('焦香斑', x,z,w,h,m,t)

for side in (-1,1):
    oval('小短腿', (.59*side,0,.565), (.264,.31,.304), meat)
    oval('丸子腳', (.685*side,-.24,.307), (.464,.53,.293), meat,
         (.14,-.095*side,.21*side))
    oval('烤色腳底', (.69*side,-.23,.149), (.413,.459,.133), honey,
         (0,-.045*side,.21*side))

group('02 · 得意的神情')
for side in (-1,1):
    x = .606*side
    z = 2.437 if side < 0 else 2.402
    tilt = (0,.085*side,.17*side)
    oval('眼白', (x,-1.241,z), (.364,.196,.451), rice, tilt)
    oval('琥珀眼', (x-.012*side,-1.307,z), (.328,.188,.411), iris, tilt)
    oval('瞳孔', (x-.019*side,-1.404,z+.047), (.271,.132,.319), eye, tilt)
    oval('大眼神光', (x-.11,-1.536,z+.167), (.09,.044,.103), white)
    if side == 1:
        glint('星星眼', (x+.104,-1.546,z-.047), .104, white, .13)
    else:
        dot('小眼神光', (x+.106,-1.535,z-.047), .045, white)
    oval('瞳底蜜光', (x+.029,-1.443,z-.287), (.075,.022,.027), light_gold,
         (0,-.12*side,0))
    patch('紅臉頰',side*1.037,2.012,.232,.107,pink,-.108*side,.042,.021)
    for dx in (-.052,.041):
        patch('臉頰短線',side*1.037+dx,2.027,.017,.048,peach,.36,.013,.066)

def expression(name, controls, size):
    line = bezier(*controls,steps=14)
    stroke(name, [skin(x,z,.033) for x,z in line],size,ink)

expression('挑眉', [(-.907,2.994),(-.821,3.102),(-.65,3.104),(-.501,3.049)],.045)
expression('壞壞眉', [(.399,2.871),(.526,2.883),(.713,2.982),(.793,3.012)],.048)
expression('單邊上揚的笑', [(-.312,2.011),(-.158,1.896),(.179,1.899),(.365,2.144)],.043)
expression('得意嘴角', [(.302,2.151),(.346,2.167),(.392,2.165),(.425,2.126)],.034)
rod('小虎牙', (.168,-1.402,1.982),(.191,-1.396,1.846),.069,rice,.18,24)
dot('圓牙尖', (.191,-1.396,1.846),.013,rice)

group('03 · 叉腰和迎風的米粉')
oval('手肘',(-1.579,.01,1.497),(.332,.364,.481),meat,(0,.425,0))
oval('叉腰',(-1.596,-.289,1.252),(.364,.391,.23),meat,(0,.31,0))
oval('小拳頭',(-1.403,-.638,1.186),(.264,.23,.245),meat)
oval('拇指',(-1.478,-.805,1.295),(.121,.113,.135),meat)

# The five loose ends curl independently in the Hsinchu wind.
for i in range(5):
    s = i-2
    start = (-1.1,-1.199,1.334+.055*s)
    bend = (-1.966,-.609,2.122+.088*s)
    end = (-2.429+.048*s,-.44,2.443+.103*s+.068*cos(i*2.6))
    path = bezier(start,(-1.52,-1.19,1.41+.103*s),(-1.48,-.84,2.19+.103*s),bend,14)
    path += bezier(bend,(-2.20,-.56,2.073+.094*s),(-2.38+.052*s,-.49,2.19+.14*s),end,10)[1:]
    stroke('飛揚米粉',path,.048,rice_gold if i==0 else rice)

for i in range(6):
    s = i-2.5
    radius = 1.55+.04*s-.009*s*s
    put(('ring',.047),'米粉一圈',(0,0,1.412+.108*s),
        (radius,radius*.914,1.49),rice_gold if i in (0,3) else rice,
        (.136+.012*s,.049-.018*s,0))

oval('辣椒結',(-1.103,-1.154,1.393),(.26,.212,.324),red,(0,-.52,0))
oval('紅繩',(-1.112,-1.213,1.398),(.209,.194,.308),chili,(0,-.52,0))
badge('結上的金星',(-1.104,-1.41,1.414),.147,angle=-.22)

group('04 · 扛在肩上的雙筷')
oval('右上臂',(1.509,-.033,1.579),(.356,.405,.514),meat,(0,-.33,0))
oval('右前臂',(1.689,-.521,1.42),(.308,.639,.288),meat,(.26,0,-.115))
oval('握筷手掌',(1.592,-1.039,1.583),(.343,.267,.329),meat,(0,.28,0))
for sign in (-1,1):
    start = Vector((1.343+.078*sign,-1.464,.846-.027*sign))
    end = Vector((2.345+.168*sign,.274,3.966-.072*sign))
    def band(a,b,r,m,taper=1):
        rod('筷子',start.lerp(end,a),start.lerp(end,b),r,m,taper,24)
    band(0,.365,.081,plum,.956)
    band(.012,.04,.083,gold)
    band(.064,.121,.082,chili)
    band(.125,.142,.083,gold)
    band(.33,.502,.078,red,.938)
    band(.345,.366,.081,gold)
    band(.465,.482,.077,gold)
    band(.50,.91,.073,wood,.591)
    band(.903,.994,.044,ivory,.75)
    dot('圓筷尖',end.lerp(start,.006),.033,ivory)

for i in range(3):
    oval('握緊的手指',(1.619+.044*i,-1.369,1.462+.135*i),
         (.203,.137,.103),meat,(0,.29,0))
oval('翹起的拇指',(1.432,-1.448,1.691),(.138,.141,.235),meat,(0,.504,0))

group('05 · 星級光環')
put(('ring',.057),'金色光環',(-.128,0,3.963),(.764,.764,.764),gold,(.296,-.164,0))
badge('頂上幸運星',(-.182,-.87,4.013),.429,angle=-.147)
glint('冠星旁閃光',(.722,-.27,4.267),.116,light_gold)
glint('筷尖閃光',(2.304,-.31,3.691),.164,light_gold,-.26)
glint('風中星光',(-1.946,-.338,3.084),.147)
for x,y,z,r,a in [(-1.938,-.724,.623,.234,-.25),(1.837,-.91,.461,.195,.21)]:
    badge('漂浮小星',(x,y,z),r,angle=a)
glint('腳邊星芒',(-1.418,-.98,.362),.12,light_gold)
glint('腳邊星芒',(2.227,-.9,.915),.143)
for x,z,r in [(-2.252,.937,.047),(-1.703,.278,.036),(1.47,.661,.049),
              (2.208,.534,.035),(-1.697,3.262,.032),(.933,3.967,.04)]:
    dot('星屑',(x,-.64,z),r,gold)

group('06 · 圖鑑攝影棚')
# A flat emissive backdrop keeps the website colour exact outside the shadow.
bg = bpy.data.materials.new('圖鑑底色')
bg.use_nodes = True
tree = bg.node_tree
tree.nodes.clear()
out = tree.nodes.new('ShaderNodeOutputMaterial')
emit = tree.nodes.new('ShaderNodeEmission')
tree.links.new(emit.outputs[0],out.inputs['Surface'])
uv = tree.nodes.new('ShaderNodeTexCoord')
dist = tree.nodes.new('ShaderNodeVectorMath')
dist.operation = 'DISTANCE'
dist.inputs[1].default_value = (.5,.5,0)
tree.links.new(uv.outputs['UV'],dist.inputs[0])
gradient(bg,dist.outputs['Value'],[(0,'100b1a'),(.21,'150f20'),(.42,'211a2f'),(.495,back)],
         emit.inputs['Color'])
put('plane','柔影',(0,2.4,.049),(1.625,.188,1),bg,(pi/2,0,0))

def light(name, location, power, size, color, shadows):
    data = bpy.data.lights.new(name,'AREA')
    data.energy, data.shape, data.size = power,'DISK',size
    data.color = color
    data.use_shadow = shadows
    ob = bpy.data.objects.new(name,data)
    parts.objects.link(ob)
    ob.location = location
    ob.rotation_euler = (Vector((0,0,1.99))-ob.location).to_track_quat('-Z','Y').to_euler()

light('奶油主光',(-3.7,-5.5,7.33),665,4.5,(1,.908,.804),True)
light('柔和補光',(4.3,-4.2,3.06),358,5,(.865,.9,1),False)
cam = bpy.data.cameras.new('方形圖鑑')
cam.type, cam.ortho_scale = 'ORTHO',5.55
scene.camera = bpy.data.objects.new('貢丸精',cam)
parts.objects.link(scene.camera)
scene.camera.location = (0,-12,2.163)
scene.camera.rotation_euler = (pi/2,0,0)
bpy.ops.render.render(write_still=True)
