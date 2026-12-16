.section .rodata
.balign 16
.globl kyzen_material_texels
kyzen_material_texels:
.incbin "assets/materials.rgba"
.incbin "assets/grove-impostors.rgba"
.incbin "assets/broadleaf.rgba"
.incbin "assets/grove-outer.rgba"
.if (. - kyzen_material_texels) != 2796192
.error "Invalid Kyzen material asset size"
.endif
.section .note.GNU-stack,"",%progbits
