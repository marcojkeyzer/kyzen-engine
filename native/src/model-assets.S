.section .rodata
.balign 16
.globl kyzen_model_blob
kyzen_model_blob:
.incbin "assets/models.kzb"
.globl kyzen_model_blob_end
kyzen_model_blob_end:
.if (kyzen_model_blob_end - kyzen_model_blob) != 14821776
.error "Invalid Kyzen model asset size"
.endif
.section .note.GNU-stack,"",%progbits
